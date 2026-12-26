import type {
  ConnectClientState,
  ConnectCommandPayload,
  ConnectConnectedController,
  ConnectDiscoveredDevice,
  ConnectPairCodeInfo,
  ConnectPairConfirmResponse,
  ConnectPairRequestEvent,
  ConnectPairWithCodeInput,
  ConnectServerStatus,
  ConnectTrack,
  ConnectTrustedDevice,
} from "@shared/types/connect";
import {
  applyRemoteLyrics,
  applyRemoteStateSnapshot,
  dispatchRemoteEvent,
  enterRemoteSession,
  exitRemoteSession,
  isRemotePlaybackActive,
  updateRemoteClockOffset,
} from "@/services/connect/remoteSession";
import { useStatusStore } from "@/stores/status";
import { useMediaStore } from "@/stores/media";
import { useSettingsStore } from "@/stores/settings";
import { queueEntries } from "@/stores/queue";
import { toast } from "@/composables/useToast";
import i18n from "@/i18n";

/** 智能接力模式：auto 根据双方播放态自动决定，control 仅遥控，transfer 转移队列 */
export type ConnectActionMode = "auto" | "control" | "transfer";

/** 裁剪本机队列项供跨机传输 */
const serializeQueueForTransfer = (): ConnectTrack[] =>
  queueEntries.value.slice(0, 2000).map((item) => {
    const t = toRaw(item.track);
    return {
      id: t.id,
      source: t.source,
      title: t.title,
      artists: t.artists.map((a) => ({ ...(a.id ? { id: a.id } : {}), name: a.name })),
      duration: t.duration,
      ...(t.extId ? { extId: t.extId } : {}),
      ...(t.mediaId ? { mediaId: t.mediaId } : {}),
      ...(t.album
        ? { album: { ...(t.album.id ? { id: t.album.id } : {}), name: t.album.name } }
        : {}),
      ...(t.cover && !t.cover.startsWith("cache://") && !t.cover.startsWith("file://")
        ? { cover: t.cover }
        : {}),
      ...(t.fee !== undefined ? { fee: t.fee } : {}),
      ...(t.plugin ? { plugin: toRaw(t.plugin) } : {}),
      ...(t.serverId ? { serverId: t.serverId } : {}),
      ...(t.originalId ? { originalId: t.originalId } : {}),
    };
  });

export const useConnectStore = defineStore("connect", () => {
  const serverStatus = ref<ConnectServerStatus>({
    listening: false,
    host: null,
    port: null,
    deviceId: "",
    deviceName: "",
    connectedClients: 0,
    controllers: [],
    advertising: false,
    error: null,
  });
  const discoveredDevices = shallowRef<ConnectDiscoveredDevice[]>([]);
  const trustedDevices = shallowRef<ConnectTrustedDevice[]>([]);
  const scanning = ref(false);
  const pendingPairRequest = ref<ConnectPairRequestEvent | null>(null);
  const pairCodeInfo = ref<ConnectPairCodeInfo | null>(null);
  const pairCodeOpen = ref(false);
  const pairingDeviceId = ref<string | null>(null);
  const pairingTarget = ref<ConnectDiscoveredDevice | null>(null);
  const pairingRequestId = ref<string | null>(null);
  const pairingExpiresAt = ref(0);
  const pairingHandshakeState = ref<
    "idle" | "sending" | "waiting" | "rejected" | "expired" | "error"
  >("idle");
  const pairingError = ref<string | null>(null);
  const clientState = ref<ConnectClientState>({
    phase: "disconnected",
    target: null,
    clockOffsetMs: 0,
    snapshot: null,
    error: null,
  });
  const remoteQueue = shallowRef<ConnectTrack[]>([]);
  const remoteQueueTotal = ref(0);
  const remoteQueueVersion = ref(0);

  const isConnected = computed(() => clientState.value.phase === "connected");
  const isRemote = computed(
    () => clientState.value.phase === "connected" || clientState.value.phase === "reconnecting",
  );
  const targetDevice = computed(() => clientState.value.target);
  const incomingControllers = computed<ConnectConnectedController[]>(
    () => serverStatus.value.controllers ?? [],
  );

  let initialized = false;
  let unsubscribers: Array<() => void> = [];
  let pairPollTimer: number | null = null;
  let pairingOnApproved: (() => void) | undefined;
  let pairingAttemptToken = 0;

  /** 拉取远端队列分页（不覆盖本机持久化队列） */
  const fetchRemoteQueue = async (): Promise<void> => {
    if (!isConnected.value) return;
    try {
      const page = await window.api.connect.fetchRemoteQueue(0, 100);
      remoteQueue.value = page.tracks;
      remoteQueueTotal.value = page.total;
      remoteQueueVersion.value = page.queueVersion;
    } catch {}
  };

  /** 拉取远端歌词快照 */
  const fetchRemoteLyrics = async (): Promise<void> => {
    if (!isConnected.value) return;
    try {
      const snap = await window.api.connect.fetchRemoteLyrics();
      applyRemoteLyrics(snap);
    } catch {}
  };

  /** 停止路径 A 轮询 */
  const stopPairPolling = (): void => {
    pairingAttemptToken += 1;
    if (pairPollTimer !== null) {
      window.clearTimeout(pairPollTimer);
      pairPollTimer = null;
    }
    pairingDeviceId.value = null;
    pairingRequestId.value = null;
    pairingExpiresAt.value = 0;
  };

  /** 取消面向指定设备的握手配对流程 */
  const cancelTargetPairing = (): void => {
    stopPairPolling();
    pairingTarget.value = null;
    pairingHandshakeState.value = "idle";
    pairingError.value = null;
    pairingOnApproved = undefined;
  };

  /** 处理远端曲目不可用提示 */
  const showUnavailableToast = (title: string, reason: string, skipped?: boolean): void => {
    const t = i18n.global.t;
    const key = `connect.unavailable.${reason}`;
    const desc = i18n.global.te(key) ? t(key) : t("connect.unavailable.failed");
    toast.warning(
      skipped
        ? t("connect.unavailable.skipped", { title, reason: desc })
        : t("connect.unavailable.notice", { title, reason: desc }),
    );
  };

  /** 应用新的控制端连接状态，处理掉线安全降级 */
  const handleClientStateChange = (next: ConnectClientState): void => {
    const wasRemote = isRemotePlaybackActive();
    clientState.value = next;
    updateRemoteClockOffset(next.clockOffsetMs);

    if (next.phase === "connected") {
      enterRemoteSession();
      if (next.snapshot) {
        applyRemoteStateSnapshot(next.snapshot, {
          onTrackChanged: () => void fetchRemoteLyrics(),
          onQueueVersionChanged: () => void fetchRemoteQueue(),
        });
      }
      void fetchRemoteQueue();
      void fetchRemoteLyrics();
      return;
    }

    if (next.phase === "disconnected" && wasRemote) {
      const prevError = next.error;
      exitRemoteSession();
      remoteQueue.value = [];
      remoteQueueTotal.value = 0;
      if (prevError) {
        toast.warning(i18n.global.t("connect.disconnectedUnexpected"));
      }
    }
  };

  /** 初始化 Store 并单次订阅主进程事件 */
  const init = async (): Promise<void> => {
    if (initialized) return;
    initialized = true;
    const [status, devices, trusted, client] = await Promise.all([
      window.api.connect.getStatus(),
      window.api.connect.getDevices(),
      window.api.connect.getTrustedDevices(),
      window.api.connect.getClientState(),
    ]);
    serverStatus.value = status;
    discoveredDevices.value = devices;
    trustedDevices.value = trusted;
    handleClientStateChange(client);

    unsubscribers = [
      window.api.connect.onStatus((val) => {
        serverStatus.value = val;
      }),
      window.api.connect.onDevicesChanged((val) => {
        discoveredDevices.value = val;
      }),
      window.api.connect.onTrustedDevicesChanged((val) => {
        trustedDevices.value = val;
      }),
      window.api.connect.onPairRequest((event) => {
        pendingPairRequest.value = event;
      }),
      window.api.connect.onPairRequestClosed((requestId) => {
        if (pendingPairRequest.value?.requestId === requestId) {
          pendingPairRequest.value = null;
        }
      }),
      window.api.connect.onClientState((state) => {
        handleClientStateChange(state);
      }),
      window.api.connect.onRemoteEvent((event) => {
        dispatchRemoteEvent(event, {
          onStateSync: (snapshot) => {
            applyRemoteStateSnapshot(snapshot, {
              onTrackChanged: () => void fetchRemoteLyrics(),
              onQueueVersionChanged: () => void fetchRemoteQueue(),
            });
          },
          onQueueChanged: () => {
            void fetchRemoteQueue();
          },
          onLyricChanged: (trackId) => {
            if (trackId) void fetchRemoteLyrics();
          },
          onTrackUnavailable: (item) => {
            showUnavailableToast(item.title, item.reason, item.skipped);
          },
        });
      }),
    ];
  };

  /** 取消所有事件订阅 */
  const dispose = (): void => {
    stopPairPolling();
    for (const off of unsubscribers) off();
    unsubscribers = [];
    initialized = false;
  };

  /**
   * 刷新局域网设备发现
   * @param force - true 为强制刷新并标记 scanning 状态，false 为后台静默扫描
   */
  const refreshDiscovery = async (force = false): Promise<void> => {
    if (force) {
      if (scanning.value) return;
      scanning.value = true;
    }
    try {
      discoveredDevices.value = await window.api.connect.refreshDiscovery(force);
    } finally {
      if (force) scanning.value = false;
    }
  };

  /** 吊销已信任设备 */
  const revokeDevice = async (deviceId: string): Promise<void> => {
    await window.api.connect.revokeDevice(deviceId);
  };

  /** 优雅断开正在控制本机的远端控制端 */
  const releaseController = async (
    deviceId: string,
    reason: "reverse" | "disconnect" = "disconnect",
  ): Promise<void> => {
    await window.api.connect.releaseController(deviceId, reason);
  };

  /**
   * 反转连接：从「被对方控制」切换为「本机控制对方」并按需接力当前播放
   * @param controller - 当前控制本机的远端设备信息
   * @returns 是否已发起或完成反转连接
   */
  const reverseConnect = async (controller: ConnectConnectedController): Promise<boolean> => {
    const matched = discoveredDevices.value.find((item) => item.id === controller.id);
    const host = matched?.host ?? controller.host;
    const port = matched?.port ?? controller.port;
    if (!host || !port) {
      toast.warning(i18n.global.t("connect.reverseUnavailable", { name: controller.name }));
      return false;
    }

    const device: ConnectDiscoveredDevice = matched ?? {
      id: controller.id,
      name: controller.name,
      type: controller.type,
      host,
      port,
      protocolVersion: 1,
      authRequired: true,
      lastSeenAt: Date.now(),
      paired: false,
      online: true,
    };

    const status = useStatusStore();
    const nextMode: ConnectActionMode =
      status.isPlaying || queueEntries.value.length > 0 ? "transfer" : "control";

    const performReverse = async (): Promise<boolean> => {
      await window.api.connect.releaseController(controller.id, "reverse");
      await new Promise<void>((resolve) => window.setTimeout(resolve, 150));
      return connectToDevice(device, nextMode);
    };

    if (!device.paired) {
      await startPairingWithDevice(device, () => {
        void performReverse();
      });
      return true;
    }

    return performReverse();
  };

  /** 路径 B：生成 6 位配对码与二维码 */
  const generatePairCode = async (): Promise<ConnectPairCodeInfo> => {
    const info = await window.api.connect.generatePairCode();
    pairCodeInfo.value = info;
    return info;
  };

  /** 取消当前配对码 */
  const cancelPairCode = async (): Promise<void> => {
    await window.api.connect.cancelPairCode();
    pairCodeInfo.value = null;
  };

  /** 路径 A：审批 incoming 配对请求 */
  const respondPairRequest = async (requestId: string, approved: boolean): Promise<void> => {
    await window.api.connect.respondPairRequest(requestId, approved);
    if (pendingPairRequest.value?.requestId === requestId) {
      pendingPairRequest.value = null;
    }
  };

  /** 路径 B：使用 6 位配对码配对 */
  const pairWithCode = async (
    input: ConnectPairWithCodeInput,
  ): Promise<ConnectPairConfirmResponse> => {
    const res = await window.api.connect.pairWithCode(input);
    if (res.status === "approved") {
      await refreshDiscovery();
    }
    return res;
  };

  /** 路径 A / 握手配对：打开配对码引导弹窗并同步向对端发起握手请求 */
  const startPairingWithDevice = async (
    device: ConnectDiscoveredDevice,
    onApproved?: () => void,
  ): Promise<void> => {
    stopPairPolling();
    const token = pairingAttemptToken;
    pairingTarget.value = device;
    pairingDeviceId.value = device.id;
    pairingHandshakeState.value = "sending";
    pairingError.value = null;
    pairingOnApproved = onApproved;
    pairCodeOpen.value = true;

    try {
      const req = await window.api.connect.requestPair(device);
      if (token !== pairingAttemptToken) return;
      pairingRequestId.value = req.requestId;
      pairingExpiresAt.value = req.expiresAt;
      pairingHandshakeState.value = "waiting";

      const poll = async (): Promise<void> => {
        if (token !== pairingAttemptToken) return;
        try {
          const res = await window.api.connect.confirmPairRequest(device, req.requestId);
          if (token !== pairingAttemptToken) return;
          if (res.status === "pending") {
            pairPollTimer = window.setTimeout(() => void poll(), 1200);
            return;
          }
          if (res.status === "approved") {
            const cb = pairingOnApproved;
            cancelTargetPairing();
            pairCodeOpen.value = false;
            toast.success(i18n.global.t("connect.pair.success", { name: res.device.name }));
            await refreshDiscovery();
            cb?.();
          } else if (res.status === "rejected") {
            stopPairPolling();
            pairingHandshakeState.value = "rejected";
            toast.warning(i18n.global.t("connect.pair.rejected"));
          } else {
            stopPairPolling();
            pairingHandshakeState.value = "expired";
            toast.warning(i18n.global.t("connect.pair.expired"));
          }
        } catch (error) {
          if (token !== pairingAttemptToken) return;
          stopPairPolling();
          pairingHandshakeState.value = "error";
          pairingError.value = formatConnectError(error, i18n.global.t("connect.pair.failed"));
        }
      };

      pairPollTimer = window.setTimeout(() => void poll(), 1000);
    } catch (error) {
      if (token !== pairingAttemptToken) return;
      stopPairPolling();
      pairingHandshakeState.value = "error";
      pairingError.value = formatConnectError(error, i18n.global.t("connect.pair.failed"));
    }
  };

  /** 提交目标设备弹窗上显示的 6 位配对码完成握手配对 */
  const submitTargetPairCode = async (code: string): Promise<ConnectPairConfirmResponse> => {
    const device = pairingTarget.value;
    if (!device) return { status: "expired" };
    const res = await pairWithCode({
      host: device.host,
      port: device.port,
      code,
      ...(pairingRequestId.value ? { requestId: pairingRequestId.value } : {}),
    });
    if (res.status === "approved") {
      const cb = pairingOnApproved;
      cancelTargetPairing();
      pairCodeOpen.value = false;
      toast.success(i18n.global.t("connect.pair.success", { name: res.device.name }));
      cb?.();
    } else if (res.status === "rejected") {
      stopPairPolling();
      pairingHandshakeState.value = "rejected";
    } else if (res.status === "expired") {
      stopPairPolling();
      pairingHandshakeState.value = "expired";
    }
    return res;
  };

  /**
   * 连接到已配对设备，按策略决定「仅遥控」或「接力转移队列」
   * 接力不覆盖目标端音量，且仅在收到 ack(ok: true) 后暂停本机引擎
   */
  const connectToDevice = async (
    device: ConnectDiscoveredDevice,
    mode: ConnectActionMode = "auto",
  ): Promise<boolean> => {
    const status = useStatusStore();
    const localWasPlaying = !isRemotePlaybackActive() && status.isPlaying;
    const localPosition = status.position;
    const localIndex = status.currentIndex;
    const localHeartMode = status.heartMode;
    const localFmMode = status.fmMode;
    const localFmOptions = { ...toRaw(status.fmOptions) };
    const localContext = status.currentPlaybackContext
      ? { ...toRaw(status.currentPlaybackContext) }
      : undefined;
    const localQueue = serializeQueueForTransfer();

    // 在 connect 前暂存本地是否要转移播放
    const hasTransferableLocal = localFmMode || localQueue.length > 0;
    const shouldTransfer =
      mode === "transfer"
        ? hasTransferableLocal
        : mode === "control"
          ? false
          : localWasPlaying && hasTransferableLocal;

    try {
      // 发起主动连接前先释放现有入站控制端，避免互控环路或被对端以忙状态拒绝
      if (incomingControllers.value.length > 0) {
        const controllers = [...incomingControllers.value];
        const matchedReverse = controllers.some((ctrl) => ctrl.id === device.id);
        for (const ctrl of controllers) {
          await window.api.connect.releaseController(
            ctrl.id,
            ctrl.id === device.id ? "reverse" : "disconnect",
          );
        }
        if (matchedReverse) {
          await new Promise<void>((resolve) => window.setTimeout(resolve, 150));
        }
      }
      // 未进入 Remote 前先连上目标设备（不触发本机暂停）
      const connected = await window.api.connect.connectToDevice(device);
      if (connected.phase !== "connected") return false;

      if (shouldTransfer) {
        const transferCmd: ConnectCommandPayload = localFmMode
          ? { action: "playPersonalFm", options: localFmOptions }
          : localHeartMode
            ? {
                action: "playHeartMode",
                tracks: localQueue,
                startIndex: Math.max(0, localIndex),
                positionMs: Math.max(0, Math.round(localPosition)),
                ...(localContext ? { context: localContext } : {}),
              }
            : {
                action: "replaceQueue",
                tracks: localQueue,
                startIndex: Math.max(0, localIndex),
                positionMs: Math.max(0, Math.round(localPosition)),
                autoPlay: localWasPlaying || !!useMediaStore().track,
                ...(localContext ? { context: localContext } : {}),
              };
        const res = await window.api.connect.sendCommand(transferCmd);
        if (!res.ok) {
          exitRemoteSession({ restorePlaying: localWasPlaying });
          await window.api.connect.disconnect();
          toast.error(res.error || i18n.global.t("connect.transferFailed"));
          return false;
        }
        // 收到被控端确认后停止本机引擎并结算清理本地上报轮次
        await window.api.player.stop();
        toast.success(i18n.global.t("connect.transferSuccess", { name: device.name }));
      } else {
        // 仅遥控模式同样停止本机引擎，防止控制端后台继续上报播放记录
        await window.api.player.stop();
        toast.success(i18n.global.t("connect.connectedTo", { name: device.name }));
      }
      return true;
    } catch (error) {
      const wasRemote = isRemotePlaybackActive();
      const prevPlaying = !wasRemote && status.isPlaying;
      toast.error(formatConnectError(error, i18n.global.t("connect.connectFailed")));
      if (prevPlaying) {
        status.state = "playing";
      }
      return false;
    }
  };

  /** 主动断开远端控制 */
  const disconnect = async (): Promise<void> => {
    await window.api.connect.disconnect();
    exitRemoteSession();
    remoteQueue.value = [];
    remoteQueueTotal.value = 0;
  };

  /**
   * 启用本机 SPlayer Connect 服务并等待端口监听完成
   * @returns 服务是否成功启动并监听
   */
  const enableService = async (): Promise<boolean> => {
    const settings = useSettingsStore();
    const saved = await settings.setSystem("connect.enabled", true);
    if (!saved) return false;
    const status = await window.api.connect.restart();
    serverStatus.value = status;
    if (status.listening) {
      toast.success(i18n.global.t("connect.enabledSuccess"));
      return true;
    }
    if (status.error?.code === "EADDRINUSE") {
      toast.error(
        i18n.global.t("settings.connect.portInUse", { port: settings.system.connect.port }),
      );
    } else {
      toast.error(status.error?.message || i18n.global.t("connect.enableFailed"));
    }
    return false;
  };

  /**
   * 格式化主进程返回的 Connect 错误信息，剥离 IPC 包装前缀并本地化网络错误标识
   * @param error - 捕获到的异常对象
   * @param fallback - 默认兜底文案
   * @returns 适合直接展示给用户的错误文本
   */
  const formatConnectError = (error: unknown, fallback: string): string => {
    if (!(error instanceof Error)) return fallback;
    const raw = error.message.replace(
      /^Error invoking remote method '[^']+':\s*(?:[A-Za-z]*Error:\s*)?/,
      "",
    );
    if (!raw.startsWith("CONNECT_ERR:")) return raw || fallback;
    const rest = raw.slice("CONNECT_ERR:".length);
    const kindSep = rest.indexOf(":");
    if (kindSep < 0) return raw;
    const kind = rest.slice(0, kindSep);
    const payload = rest.slice(kindSep + 1);
    if (kind === "BUSY") {
      return i18n.global.t("connect.errors.busy", { name: payload });
    }
    if (kind === "TIMEOUT") {
      return i18n.global.t("connect.errors.timeout", { target: payload });
    }
    if (kind === "REFUSED") {
      return i18n.global.t("connect.errors.refused", { target: payload });
    }
    if (kind === "NOT_FOUND") {
      return i18n.global.t("connect.errors.notFound", { target: payload });
    }
    if (kind === "INVALID_HOST") {
      return i18n.global.t("connect.errors.invalidHost", { target: payload });
    }
    if (kind === "UNREACHABLE" || kind === "NETWORK") {
      // 从末尾拆分，避免破坏 IPv6 目标地址中的冒号
      const detailSep = payload.lastIndexOf(":");
      const target = detailSep > 0 ? payload.slice(0, detailSep) : payload;
      const detail = detailSep > 0 ? payload.slice(detailSep + 1) : "";
      return i18n.global.t(
        kind === "UNREACHABLE" ? "connect.errors.unreachable" : "connect.errors.network",
        { target, detail },
      );
    }
    return raw;
  };

  /** 向当前远端设备发送指令 */
  const sendCommand = (command: ConnectCommandPayload) => window.api.connect.sendCommand(command);

  return {
    serverStatus,
    discoveredDevices,
    trustedDevices,
    scanning,
    pendingPairRequest,
    pairCodeInfo,
    pairCodeOpen,
    pairingDeviceId,
    pairingTarget,
    pairingRequestId,
    pairingExpiresAt,
    pairingHandshakeState,
    pairingError,
    clientState,
    remoteQueue,
    remoteQueueTotal,
    remoteQueueVersion,
    isConnected,
    isRemote,
    targetDevice,
    incomingControllers,
    init,
    dispose,
    refreshDiscovery,
    enableService,
    revokeDevice,
    releaseController,
    reverseConnect,
    generatePairCode,
    cancelPairCode,
    respondPairRequest,
    pairWithCode,
    startPairingWithDevice,
    submitTargetPairCode,
    cancelTargetPairing,
    stopPairPolling,
    formatConnectError,
    connectToDevice,
    disconnect,
    sendCommand,
    fetchRemoteQueue,
    fetchRemoteLyrics,
  };
});
