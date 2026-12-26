import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { app as electronApp } from "electron";
import { Hono } from "hono";
import { serve, upgradeWebSocket } from "@hono/node-server";
import { WebSocketServer } from "ws";
import {
  CONNECT_PROTOCOL_VERSION,
  type ConnectClientState,
  type ConnectCommandPayload,
  type ConnectConnectedController,
  type ConnectDeviceInfo,
  type ConnectDiscoveredDevice,
  type ConnectPairCodeInfo,
  type ConnectServerStatus,
  type ConnectStateSnapshot,
  type ConnectTrackUnavailableEvent,
  type ConnectTrustedDevice,
} from "@shared/types/connect";
import { store } from "@main/store";
import { configDir } from "@main/utils/paths";
import { broadcast } from "@main/utils/broadcast";
import { connectLog } from "@main/utils/logger";
import * as nowPlaying from "@main/services/nowPlaying";
import { playerControl, onControlStateChanged } from "@main/services/playerControl";
import { searchLibrary, searchOnline } from "@main/services/music";
import { getStreamingConfig } from "@main/services/streaming/config";
import { createConnectAuthManager } from "./auth";
import { createConnectWsHub } from "./ws";
import { buildConnectRoutes } from "./routes";
import { createConnectDiscovery, getLanAddress, listSameSubnetArpHosts } from "./discovery";
import { createConnectClient } from "./client";
import { stripTrackForConnect } from "./trackCodec";

let runningServer: Server | null = null;
let runningWss: WebSocketServer | null = null;
let runningPort: number | null = null;
let runningHost: string | null = null;
let lastError: { code: string; message: string } | null = null;
let stateSeq = 0;
let queueVersion = 0;
let unsubscribeListeners: Array<() => void> = [];

/** 获取本机显示名称，去除 macOS 主机名末尾的 .local 后缀 */
const getDeviceName = (): string => {
  const custom = store.get("connect.deviceName")?.trim();
  if (custom) return custom;
  const host = os
    .hostname()
    .replace(/\.local$/i, "")
    .trim();
  return host || "SPlayer Desktop";
};

/** 构造本机 Connect 设备信息 */
const getSelfInfo = (): ConnectDeviceInfo => ({
  id: authManager.getDeviceId(),
  name: getDeviceName(),
  type: "desktop",
  protocolVersion: CONNECT_PROTOCOL_VERSION,
  appVersion: electronApp.getVersion(),
  port: runningPort ?? store.get("connect.port"),
  authRequired: true,
  capabilities: [
    "play",
    "pause",
    "stop",
    "next",
    "prev",
    "seek",
    "setVolume",
    "setPlayMode",
    "toggleLike",
    "playTrack",
    "replaceQueue",
    "playAtIndex",
    "addToQueue",
    "removeFromQueue",
    "moveQueueItem",
    "clearQueue",
    "playHeartMode",
    "exitHeartMode",
    "playPersonalFm",
    "dislikeFm",
  ],
});

/** 从本机流媒体配置构建 serverId -> url 查找函数 */
const resolveLocalServerUrl = (serverId: string): string | undefined =>
  getStreamingConfig().servers.find((server) => server.id === serverId)?.url;

/** 构建权威播放状态锚点快照 */
const buildStateSnapshot = (): ConnectStateSnapshot => {
  const status = playerControl.getStatus();
  const light = nowPlaying.lightSnapshot();
  const special = playerControl.getSpecialMode();
  stateSeq += 1;
  return {
    stateSeq,
    queueVersion,
    state: status.state,
    positionMs: light.position,
    durationMs: status.durationMs,
    anchorServerMs: light.sendTimestamp,
    speed: light.speed,
    volume: status.volume,
    repeat: status.repeat,
    shuffle: status.shuffle,
    currentIndex: status.currentIndex,
    track: light.track ? stripTrackForConnect(light.track, resolveLocalServerUrl) : null,
    liked: light.liked,
    lyricAvailable: light.lyricAvailable,
    lyricOffsetMs: light.lyricOffsetMs,
    heartMode: special.heartMode,
    fmMode: special.fmMode,
    ...(special.fmOptions ? { fmOptions: special.fmOptions } : {}),
  };
};

/** 认证与信任设备管理器 */
const authManager = createConnectAuthManager(path.join(configDir, "connect.json"), {
  getSelfInfo,
  onPairRequest: (event) => broadcast("connect:pairRequest", event),
  onPairRequestClosed: (requestId) => broadcast("connect:pairRequestClosed", requestId),
  onTrustedDevicesChanged: (devices) => broadcast("connect:trustedDevices", enrichTrusted(devices)),
  onDeviceRevoked: (deviceId) => {
    wsHub.kickDevice(deviceId);
    if (connectClient.getState().target?.id === deviceId) {
      void connectClient.disconnect();
    }
    publishDevices();
  },
});

/** 附加综合在线状态的统一已配对设备列表（入站 WS、当前控制目标或发现池在线） */
const enrichTrusted = (devices?: ConnectTrustedDevice[]): ConnectTrustedDevice[] => {
  const onlineIds = wsHub.getOnlineClientIds();
  const activeTargetId = connectClient.getState().target?.id;
  if (activeTargetId) onlineIds.add(activeTargetId);
  for (const d of discovery.getDevices()) onlineIds.add(d.id);
  return (devices ?? authManager.listTrustedDevices(onlineIds)).map((item) => ({
    ...item,
    online: onlineIds.has(item.id),
  }));
};

/** 推送运行状态到渲染层 */
const publishStatus = (): void => {
  broadcast("connect:status", getConnectStatus());
  broadcast("connect:trustedDevices", enrichTrusted());
};

/**
 * 合并局域网实时发现池、已配对设备与当前连接目标，并按「已连接 → 已配对在线 → 已配对离线 → 未配对」排序
 * @param liveDevices - mDNS / UDP 广播 / HTTP 探测到的在线设备
 * @returns 合并排序后的完整设备列表
 */
const mergeAndSortDevices = (liveDevices: ConnectDiscoveredDevice[]): ConnectDiscoveredDevice[] => {
  const activeTarget = connectClient.getState().target;
  const activeTargetId = activeTarget?.id;
  const merged = new Map<string, ConnectDiscoveredDevice>();

  for (const device of liveDevices) {
    merged.set(device.id, {
      ...device,
      paired: authManager.isOutgoingPaired(device.id),
      online: true,
    });
  }

  for (const entry of authManager.listOutgoingTokens()) {
    const existing = merged.get(entry.deviceId);
    if (existing) {
      merged.set(entry.deviceId, { ...existing, paired: true, online: true });
    } else {
      merged.set(entry.deviceId, {
        id: entry.deviceId,
        name: entry.deviceName || entry.deviceId,
        type: "desktop",
        host: entry.host,
        port: entry.port,
        protocolVersion: CONNECT_PROTOCOL_VERSION,
        authRequired: true,
        lastSeenAt: entry.pairedAt,
        paired: true,
        online: false,
      });
    }
  }

  if (activeTarget) {
    const existing = merged.get(activeTarget.id);
    merged.set(activeTarget.id, {
      ...(existing ?? activeTarget),
      paired: true,
      online: true,
    });
  }

  const rank = (d: ConnectDiscoveredDevice): number => {
    if (d.id === activeTargetId) return 0;
    if (d.paired && d.online) return 1;
    if (d.paired) return 2;
    return 3;
  };

  return Array.from(merged.values()).sort((a, b) => {
    const diff = rank(a) - rank(b);
    if (diff !== 0) return diff;
    return a.name.localeCompare(b.name);
  });
};

/** 向渲染层广播合并排序后的完整设备列表 */
const publishDevices = (): void => {
  broadcast("connect:devices", mergeAndSortDevices(discovery.getDevices()));
};

/** WS 会话集线器 */
const wsHub = createConnectWsHub({
  auth: authManager,
  player: playerControl,
  getSelfInfo,
  buildStateSnapshot,
  getStreamingServers: () => getStreamingConfig().servers,
  canAcceptController: () =>
    connectClient.getState().phase === "disconnected"
      ? { ok: true }
      : { ok: false, error: `CONNECT_ERR:BUSY:${getDeviceName()}` },
  onClientsChanged: publishStatus,
});

/** mDNS 与 UDP 广播发现 */
const discovery = createConnectDiscovery({
  getSelfInfo: () => (runningServer ? getSelfInfo() : null),
  onDevicesChanged: () => publishDevices(),
});

/** 控制端客户端 */
export const connectClient = createConnectClient({
  auth: authManager,
  getSelfIdentity: () => ({
    clientId: authManager.getDeviceId(),
    clientName: getDeviceName(),
    ...(runningPort ? { clientPort: runningPort } : {}),
  }),
  getSelfInfo: () => (runningServer ? getSelfInfo() : null),
  onStateChanged: (state: ConnectClientState) => {
    broadcast("connect:clientState", state);
    publishDevices();
  },
  onRemoteEvent: (event) => broadcast("connect:remoteEvent", event),
  onOutgoingPaired: (device) => {
    discovery.upsertDevice(device);
    publishDevices();
  },
});

/** 规范化 IPv4 远端地址（去除 ::ffff: 映射前缀） */
const normalizeRemoteHost = (raw: string | undefined): string | undefined => {
  if (!raw) return undefined;
  return raw.startsWith("::ffff:") ? raw.slice(7) : raw;
};

/** 补全控制端已知的局域网地址与端口（便于被控端一键反转连接） */
const enrichControllers = (): ConnectConnectedController[] => {
  const discoveredById = new Map(discovery.getDevices().map((item) => [item.id, item]));
  const outgoingById = new Map(
    authManager.listOutgoingTokens().map((item) => [item.deviceId, item]),
  );
  return wsHub.getConnectedControllers().map((ctrl) => {
    const live = discoveredById.get(ctrl.id);
    const saved = outgoingById.get(ctrl.id);
    const host = ctrl.host ?? live?.host ?? saved?.host;
    const port = ctrl.port ?? live?.port ?? saved?.port;
    return {
      ...ctrl,
      ...(host ? { host } : {}),
      ...(port ? { port } : {}),
    };
  });
};

/** 读取 Connect 服务运行时状态 */
export const getConnectStatus = (): ConnectServerStatus => ({
  listening: runningServer !== null,
  host: runningHost,
  port: runningPort,
  deviceId: authManager.getDeviceId(),
  deviceName: getDeviceName(),
  connectedClients: wsHub.getClientCount(),
  controllers: enrichControllers(),
  advertising: discovery.isAdvertising(),
  error: lastError,
});

/** 绑定低频状态事件，绝不订阅高频 position */
const attachStateListeners = (): void => {
  if (unsubscribeListeners.length > 0) return;
  unsubscribeListeners = [
    nowPlaying.onStateChange(() => {
      if (wsHub.getClientCount() === 0) return;
      wsHub.broadcast({ type: "stateSync", snapshot: buildStateSnapshot() });
    }),
    nowPlaying.onLyricChange((snap) => {
      if (wsHub.getClientCount() === 0) return;
      wsHub.broadcast({
        type: "lyricChanged",
        trackId: snap.track?.id ?? null,
        available: snap.lyric.length > 0,
        lyricOffsetMs: snap.lyricOffsetMs,
      });
    }),
    onControlStateChanged(() => {
      if (wsHub.getClientCount() === 0) return;
      wsHub.broadcast({ type: "stateSync", snapshot: buildStateSnapshot() });
    }),
  ];
};

/** 卸载状态事件监听器 */
const detachStateListeners = (): void => {
  for (const off of unsubscribeListeners) off();
  unsubscribeListeners = [];
};

/** 启动 SPlayer Connect 局域网服务 */
export const startConnectServer = (): Promise<ConnectServerStatus> =>
  new Promise((resolve) => {
    if (runningServer) {
      resolve(getConnectStatus());
      return;
    }
    if (!store.get("connect.enabled")) {
      resolve(getConnectStatus());
      return;
    }

    const port = store.get("connect.port");
    const app = new Hono();
    const routes = buildConnectRoutes({
      auth: authManager,
      getSelfInfo,
      buildStateSnapshot,
      getQueueSnapshot: async (offset, limit) => {
        const snapshot = await playerControl.getQueue({ offset, limit });
        return {
          queueVersion,
          tracks: snapshot.tracks.map((track) =>
            stripTrackForConnect(track, resolveLocalServerUrl),
          ),
          total: snapshot.total,
          currentIndex: snapshot.currentIndex,
          offset: snapshot.offset,
        };
      },
      getLyricSnapshot: () => nowPlaying.lyricSnapshot(),
      searchOnline,
      searchLibrary,
      onReciprocalPaired: (device) => {
        discovery.upsertDevice(device);
        publishDevices();
      },
    });

    app.route("/connect/v1", routes);
    app.get(
      "/connect/ws",
      upgradeWebSocket((c) => {
        const incoming = (
          c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined
        )?.incoming;
        const remoteHost = normalizeRemoteHost(incoming?.socket?.remoteAddress);
        return wsHub.createHandlers(remoteHost);
      }),
    );
    app.get("/", (c) => c.text("SPlayer Next Connect service"));

    const wss = new WebSocketServer({ noServer: true });
    let settled = false;

    const server = serve({
      fetch: app.fetch,
      port,
      hostname: "0.0.0.0",
      websocket: { server: wss },
    }) as Server;

    server.once("error", (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      lastError = { code: err.code ?? "UNKNOWN", message: err.message };
      connectLog.error(`Connect 服务监听 ${port} 失败 (${lastError.code}): ${lastError.message}`);
      wss.close();
      try {
        server.close();
      } catch {}
      runningServer = null;
      runningWss = null;
      runningPort = null;
      runningHost = null;
      publishStatus();
      resolve(getConnectStatus());
    });

    server.once("listening", () => {
      if (settled) return;
      settled = true;
      runningServer = server;
      runningWss = wss;
      runningPort = port;
      runningHost = getLanAddress() ?? "127.0.0.1";
      lastError = null;
      attachStateListeners();
      void discovery.start(true).then(() => publishStatus());
      connectLog.info(`Connect 服务已启动: http://${runningHost}:${port}`);
      resolve(getConnectStatus());
    });
  });

/** 探测指定 host:port 列表的 /connect/v1/info 端点 */
const probeTargets = async (targets: Array<{ host: string; port: number }>): Promise<void> => {
  const unique = new Map<string, { host: string; port: number }>();
  for (const t of targets) {
    if (!t.host || !Number.isInteger(t.port) || t.port < 1 || t.port > 65535) continue;
    unique.set(`${t.host}:${t.port}`, t);
  }
  await Promise.allSettled(
    Array.from(unique.values()).map(async (entry) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FORCE_PROBE_TIMEOUT_MS);
      try {
        const res = await fetch(`http://${entry.host}:${entry.port}/connect/v1/info`, {
          signal: controller.signal,
        });
        if (!res.ok) return;
        const info = (await res.json()) as ConnectDeviceInfo;
        if (!info?.id || info.id === authManager.getDeviceId()) return;
        discovery.upsertDevice({
          id: info.id,
          name: info.name || info.id,
          type: info.type,
          host: entry.host,
          port: info.port || entry.port,
          protocolVersion: info.protocolVersion,
          authRequired: info.authRequired,
          lastSeenAt: Date.now(),
          online: true,
        });
      } catch {
        // 离线或非 Connect 设备静默忽略
      } finally {
        clearTimeout(timer);
      }
    }),
  );
};

/** 对已配对设备与同子网 ARP 邻接表执行 HTTP /info 探测 */
const probeKnownAndArpHosts = async (includeArp: boolean): Promise<void> => {
  const targets: Array<{ host: string; port: number }> = authManager
    .listOutgoingTokens()
    .map((item) => ({ host: item.host, port: item.port }));

  if (includeArp) {
    const arpHosts = await listSameSubnetArpHosts();
    const defaultPort = store.get("connect.port");
    for (const host of arpHosts) {
      targets.push({ host, port: 14560 });
      if (defaultPort !== 14560) targets.push({ host, port: defaultPort });
    }
  }
  await probeTargets(targets);
};

/** 启动常驻局域网发现扫描（mDNS + UDP 广播 + 初始 ARP/已配对探测，独立于被控服务开关） */
export const startConnectDiscovery = async (): Promise<void> => {
  await discovery.start(runningServer !== null);
  broadcast("connect:status", getConnectStatus());
  publishDevices();
  void probeKnownAndArpHosts(true);
};

/** 停止 Connect 服务与对外广播，但保持局域网常驻浏览扫描 */
export const stopConnectServer = async (): Promise<void> => {
  await connectClient.disconnect();
  discovery.setAdvertising(false);
  detachStateListeners();
  authManager.clearEphemeral();
  if (!runningServer) {
    publishStatus();
    return;
  }
  const server = runningServer;
  const wss = runningWss;
  runningServer = null;
  runningWss = null;
  runningPort = null;
  runningHost = null;
  wsHub.closeAll();
  publishStatus();
  await new Promise<void>((resolve) => {
    for (const client of wss?.clients ?? []) client.terminate();
    wss?.close();
    server.close((err) => {
      if (err) connectLog.warn("Connect 服务关闭异常:", err);
      else connectLog.info("Connect 服务已关闭");
      resolve();
    });
    server.closeAllConnections?.();
  });
};

/** 应用退出时彻底关闭 Connect 服务端与常驻 mDNS 套接字 */
export const shutdownConnect = async (): Promise<void> => {
  await stopConnectServer();
  discovery.stop();
};

/** 配置变更后重启 Connect 服务 */
export const restartConnectServer = async (): Promise<ConnectServerStatus> => {
  await stopConnectServer();
  return startConnectServer();
};

/** 获取当前合并排序后的所有设备（已配对优先） */
export const getDiscoveredDevices = (): ConnectDiscoveredDevice[] =>
  mergeAndSortDevices(discovery.getDevices());

/** 强制刷新局域网探测窗口时长与脉冲时刻（毫秒） */
const FORCE_REFRESH_WINDOW_MS = 1800;
const FORCE_REFRESH_PULSE_DELAYS_MS = [500, 1200];
const FORCE_PROBE_TIMEOUT_MS = 1200;

/**
 * 刷新局域网设备发现
 * @param force - true 为强制刷新（清缓存 + 多脉冲 mDNS/UDP 广播 + 已配对与同子网 ARP 兜底探测），false 为静默查询
 * @returns 最新合并排序后的设备列表
 */
export const refreshConnectDiscovery = async (
  force = false,
): Promise<ConnectDiscoveredDevice[]> => {
  const startedNow = !discovery.isRunning();
  if (startedNow) {
    await discovery.start(runningServer !== null);
  }
  if (!force) {
    if (!startedNow) discovery.browse();
    void probeKnownAndArpHosts(false);
    return getDiscoveredDevices();
  }

  const activeTargetId = connectClient.getState().target?.id;
  const preserveIds = activeTargetId ? new Set([activeTargetId]) : undefined;
  discovery.resetDevices(preserveIds);

  discovery.browse();
  const pulseTimers = FORCE_REFRESH_PULSE_DELAYS_MS.map((delay) =>
    setTimeout(() => discovery.browse(), delay),
  );
  const probeTask = probeKnownAndArpHosts(true);
  const windowTask = new Promise<void>((resolve) => setTimeout(resolve, FORCE_REFRESH_WINDOW_MS));

  try {
    await Promise.all([probeTask, windowTask]);
  } finally {
    for (const timer of pulseTimers) clearTimeout(timer);
  }
  return getDiscoveredDevices();
};

/** 读取已信任设备列表 */
export const getTrustedDevices = (): ConnectTrustedDevice[] => enrichTrusted();

/** 吊销已信任设备并立即踢下线活跃 WS */
export const revokeTrustedDevice = (deviceId: string): void => {
  authManager.revokeDevice(deviceId);
};

/** 优雅释放指定控制端会话（如反转连接或主动断开） */
export const releaseController = (
  deviceId: string,
  reason: "reverse" | "disconnect" = "disconnect",
): void => {
  wsHub.releaseDevice(deviceId, reason);
};

/** 生成路径 B 6 位配对码与二维码信息 */
export const generatePairCode = (): ConnectPairCodeInfo => {
  const host = runningHost ?? getLanAddress() ?? "127.0.0.1";
  const port = runningPort ?? store.get("connect.port");
  return authManager.generatePairCode(host, port);
};

/** 取消当前配对码 */
export const cancelPairCode = (): void => {
  authManager.cancelPairCode();
};

/** 响应路径 A 配对请求 */
export const respondPairRequest = (requestId: string, approved: boolean): void => {
  authManager.respondPairRequest(requestId, approved);
};

/** 通知已连接的控制端队列已发生变化 */
export const notifyConnectQueueChanged = (total: number, currentIndex: number): void => {
  queueVersion += 1;
  if (wsHub.getClientCount() === 0) return;
  wsHub.broadcast({ type: "queueChanged", queueVersion, total, currentIndex });
};

/** 向已连接的控制端上报曲目不可用事件 */
export const reportTrackUnavailable = (event: ConnectTrackUnavailableEvent): void => {
  if (wsHub.getClientCount() === 0) return;
  wsHub.broadcast({ type: "trackUnavailable", ...event });
};

/**
 * 归一化曲目载荷（附带流媒体 serverUrl、过滤本地封面路径）后发送控制指令
 * @param command - 原始控制指令载荷
 * @returns 被控端 ack 结果
 */
export const sendConnectCommand = (
  command: ConnectCommandPayload,
): Promise<{ ok: boolean; error?: string; data?: unknown }> => {
  let normalized = command;
  if (command.action === "playTrack") {
    normalized = {
      ...command,
      track: stripTrackForConnect(command.track, resolveLocalServerUrl),
    };
  } else if (command.action === "replaceQueue" || command.action === "addToQueue") {
    normalized = {
      ...command,
      tracks: command.tracks.map((track) => stripTrackForConnect(track, resolveLocalServerUrl)),
    };
  } else if (command.action === "playHeartMode" && command.tracks?.length) {
    normalized = {
      ...command,
      tracks: command.tracks.map((track) => stripTrackForConnect(track, resolveLocalServerUrl)),
    };
  }
  return connectClient.sendCommand(normalized);
};
