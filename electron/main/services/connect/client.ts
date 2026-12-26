import { randomUUID } from "node:crypto";
import type { Dispatcher } from "undici";
import WebSocket from "ws";
import { parseConnectHost } from "@shared/utils/connectHost";
import {
  CONNECT_WS_CLOSE_BUSY,
  CONNECT_WS_CLOSE_UNAUTHORIZED,
  type ConnectClientState,
  type ConnectCommandPayload,
  ConnectDeviceInfo,
  ConnectDiscoveredDevice,
  ConnectLyricSnapshot,
  ConnectPairConfirmResponse,
  ConnectPairRequestResponse,
  ConnectPairWithCodeInput,
  ConnectQueueSnapshot,
  ConnectStateSnapshot,
  ConnectWsClientMessage,
  ConnectWsServerMessage,
} from "@shared/types/connect";
import { connectLog } from "@main/utils/logger";
import type { ConnectAuthManager } from "./auth";

const COMMAND_TIMEOUT_MS = 15_000;
const PING_INTERVAL_MS = 15_000;
const HTTP_TIMEOUT_MS = 8_000;
const MAX_RECONNECT_ATTEMPTS = 2;

interface PendingCommand {
  resolve: (result: { ok: boolean; error?: string; data?: unknown }) => void;
  timer: NodeJS.Timeout;
}

/**
 * 将底层 HTTP / WebSocket 连接错误映射为结构化错误标识，供渲染层做本地化提示
 * @param target - 目标主机与端口标签（如 192.168.1.2:14560）
 * @param error - 原始异常对象
 * @returns 结构化错误标识字符串
 */
export const describeConnectNetworkError = (target: string, error: unknown): string => {
  if (error instanceof Error && error.name === "AbortError") {
    return `CONNECT_ERR:TIMEOUT:${target}`;
  }
  const cause = error instanceof Error ? error.cause : undefined;
  const errObj = (cause instanceof Error ? cause : error) as NodeJS.ErrnoException | undefined;
  const code = errObj?.code;
  if (code === "ECONNREFUSED") {
    return `CONNECT_ERR:REFUSED:${target}`;
  }
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH" || code === "EPERM" || code === "EACCES") {
    return `CONNECT_ERR:UNREACHABLE:${target}:${code}`;
  }
  if (code === "ENOTFOUND") {
    return `CONNECT_ERR:NOT_FOUND:${target}`;
  }
  if (code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT") {
    return `CONNECT_ERR:TIMEOUT:${target}`;
  }
  const detail = code || errObj?.message || String(error);
  return `CONNECT_ERR:NETWORK:${target}:${detail}`;
};

/** 创建 Connect 控制端客户端（运行于主进程，避免 Token 暴露给渲染层） */
export const createConnectClient = (options: {
  auth: ConnectAuthManager;
  getSelfIdentity: () => { clientId: string; clientName: string; clientPort?: number };
  getSelfInfo?: () => ConnectDeviceInfo | null;
  onStateChanged: (state: ConnectClientState) => void;
  onRemoteEvent: (event: ConnectWsServerMessage) => void;
  onOutgoingPaired?: (device: ConnectDiscoveredDevice) => void;
}) => {
  let ws: WebSocket | null = null;
  let pingTimer: NodeJS.Timeout | null = null;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let reconnectAttempts = 0;
  let manualDisconnect = false;
  let lastStateSeq = -1;
  let directDispatcher: Dispatcher | null = null;
  const pingSentAt = new Map<string, number>();
  const pendingCommands = new Map<string, PendingCommand>();

  let state: ConnectClientState = {
    phase: "disconnected",
    target: null,
    clockOffsetMs: 0,
    snapshot: null,
    error: null,
  };

  /** 更新客户端状态并通知订阅方 */
  const setState = (patch: Partial<ConnectClientState>): void => {
    state = { ...state, ...patch };
    options.onStateChanged({ ...state });
  };

  /** 清理在途命令、心跳与重连定时器 */
  const clearTimers = (rejectReason?: string): void => {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (rejectReason) {
      for (const [cmdId, pending] of pendingCommands) {
        clearTimeout(pending.timer);
        pending.resolve({ ok: false, error: rejectReason });
        pendingCommands.delete(cmdId);
      }
    }
    pingSentAt.clear();
  };

  /** 构建基础 HTTP 地址 */
  const baseUrl = (host: string, port: number): string => {
    const normalized = parseConnectHost(host);
    if (!normalized) throw new Error(`CONNECT_ERR:INVALID_HOST:${host}`);
    return `http://${normalized.host}:${port}/connect/v1`;
  };

  /** 发起带超时的局域网直连 JSON HTTP 请求，避免受全局手动代理影响 */
  const requestJson = async <T>(
    url: string,
    init: RequestInit = {},
    token?: string,
  ): Promise<T> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
    try {
      const { fetch: undiciFetch, Agent } = await import("undici");
      directDispatcher ??= new Agent();
      const headers = new Headers(init.headers);
      if (init.body && !headers.has("content-type")) {
        headers.set("content-type", "application/json");
      }
      if (token) headers.set("authorization", `Bearer ${token}`);
      let res: Awaited<ReturnType<typeof undiciFetch>>;
      try {
        res = await undiciFetch(url, {
          ...(init as Parameters<typeof undiciFetch>[1]),
          headers,
          signal: controller.signal,
          dispatcher: directDispatcher,
        });
      } catch (error) {
        const hostLabel = (() => {
          try {
            return new URL(url).host;
          } catch {
            return url;
          }
        })();
        const tokenErr = describeConnectNetworkError(hostLabel, error);
        connectLog.warn(`Connect HTTP 请求失败: ${url} (${tokenErr})`);
        throw new Error(tokenErr);
      }
      const data = (await res.json().catch(() => null)) as T | { error?: string } | null;
      if (!res.ok) {
        const isPairStatus =
          data && typeof data === "object" && "status" in data && typeof data.status === "string";
        if (isPairStatus) return data as T;
        const message =
          data && typeof data === "object" && "error" in data && data.error
            ? String(data.error)
            : `HTTP ${res.status}`;
        throw new Error(message);
      }
      return data as T;
    } finally {
      clearTimeout(timer);
    }
  };

  /** 获取目标设备的已保存凭据 */
  const requireToken = (device: ConnectDiscoveredDevice): string => {
    const entry = options.auth.getOutgoingToken(device.id);
    if (!entry?.token) throw new Error("Device is not paired");
    return entry.token;
  };

  /** 发送 WS JSON 消息 */
  const sendFrame = (frame: ConnectWsClientMessage): boolean => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(frame));
    return true;
  };

  /** 发送一次 ping 测量往返延迟与时钟偏移 */
  const sendPing = (): void => {
    const clientTimeMs = Date.now();
    pingSentAt.set(String(clientTimeMs), clientTimeMs);
    if (pingSentAt.size > 8) {
      const oldest = pingSentAt.keys().next().value;
      if (oldest) pingSentAt.delete(oldest);
    }
    sendFrame({ type: "ping", clientTimeMs });
  };

  /** 启动 WS 连接并完成首帧认证 */
  const openSocket = (
    device: ConnectDiscoveredDevice,
    token: string,
  ): Promise<ConnectClientState> =>
    new Promise((resolve, reject) => {
      const normalizedHost = parseConnectHost(device.host)?.host ?? device.host;
      const targetLabel = `${normalizedHost}:${device.port}`;
      const socket = new WebSocket(`ws://${normalizedHost}:${device.port}/connect/ws`);
      ws = socket;
      let settled = false;
      let lastSocketError: string | null = null;

      const finishReject = (error: string): void => {
        if (settled) return;
        settled = true;
        clearTimers(error);
        try {
          socket.close();
        } catch {}
        if (ws === socket) ws = null;
        setState({ phase: "disconnected", target: null, error });
        reject(new Error(error));
      };

      const authTimer = setTimeout(() => {
        finishReject(`CONNECT_ERR:TIMEOUT:${targetLabel}`);
      }, 6_000);

      socket.on("open", () => {
        const self = options.getSelfIdentity();
        socket.send(
          JSON.stringify({
            type: "auth",
            token,
            clientId: self.clientId,
            clientName: self.clientName,
            clientType: "desktop",
            ...(self.clientPort ? { clientPort: self.clientPort } : {}),
          } satisfies ConnectWsClientMessage),
        );
      });

      socket.on("message", (raw) => {
        let msg: ConnectWsServerMessage;
        try {
          msg = JSON.parse(raw.toString()) as ConnectWsServerMessage;
        } catch {
          return;
        }

        if (msg.type === "authOk") {
          clearTimeout(authTimer);
          reconnectAttempts = 0;
          lastStateSeq = -1;
          const now = Date.now();
          setState({
            phase: "connected",
            target: device,
            clockOffsetMs: msg.serverTimeMs - now,
            error: null,
          });
          if (!pingTimer) {
            sendPing();
            pingTimer = setInterval(sendPing, PING_INTERVAL_MS);
            pingTimer.unref?.();
          }
          if (!settled) {
            settled = true;
            resolve({ ...state });
          }
          // 对旧版已单向配对设备在重连成功后静默升级为双向信任
          if (options.getSelfIdentity().clientPort && !options.auth.hasIncomingTrust(device.id)) {
            void offerReciprocalTrust(
              {
                id: device.id,
                name: device.name,
                type: device.type,
                host: device.host,
                port: device.port,
              },
              token,
            );
          }
          return;
        }

        if (msg.type === "authError") {
          clearTimeout(authTimer);
          if (
            !msg.error.startsWith("CONNECT_ERR:BUSY:") &&
            (msg.error.includes("revoked") || msg.error.includes("invalid token"))
          ) {
            options.auth.removeOutgoingToken(device.id);
          }
          finishReject(msg.error);
          return;
        }

        if (msg.type === "sessionReleased") {
          manualDisconnect = true;
          clearTimers("Session released by host");
          try {
            socket.close(1000, "session released");
          } catch {}
          if (ws === socket) ws = null;
          lastStateSeq = -1;
          setState({ phase: "disconnected", target: null, snapshot: null, error: null });
          return;
        }

        if (msg.type === "pong") {
          const receivedAt = Date.now();
          const sentAt = pingSentAt.get(String(msg.clientTimeMs)) ?? msg.clientTimeMs;
          pingSentAt.delete(String(msg.clientTimeMs));
          const midpoint = (sentAt + receivedAt) / 2;
          setState({ clockOffsetMs: Math.round(msg.serverTimeMs - midpoint) });
          return;
        }

        if (msg.type === "ack") {
          const pending = pendingCommands.get(msg.cmdId);
          if (pending) {
            clearTimeout(pending.timer);
            pendingCommands.delete(msg.cmdId);
            pending.resolve({ ok: msg.ok, error: msg.error, data: msg.data });
          }
          return;
        }

        if (msg.type === "stateSync") {
          if (msg.snapshot.stateSeq <= lastStateSeq) return;
          lastStateSeq = msg.snapshot.stateSeq;
          setState({ snapshot: msg.snapshot });
        }

        options.onRemoteEvent(msg);
      });

      socket.on("close", (code, reason) => {
        clearTimeout(authTimer);
        if (ws !== socket) return;
        ws = null;
        clearTimers("Connection closed");
        const reasonText = reason?.toString() || `Disconnected (${code})`;
        if (!settled) {
          settled = true;
          const failure = lastSocketError || reasonText;
          setState({ phase: "disconnected", target: null, error: failure });
          reject(new Error(failure));
          return;
        }
        if (
          manualDisconnect ||
          code === CONNECT_WS_CLOSE_UNAUTHORIZED ||
          code === CONNECT_WS_CLOSE_BUSY
        ) {
          setState({
            phase: "disconnected",
            target: null,
            snapshot: null,
            error: manualDisconnect ? null : reasonText,
          });
          return;
        }
        if (reconnectAttempts < MAX_RECONNECT_ATTEMPTS && state.target) {
          const target = state.target;
          reconnectAttempts += 1;
          setState({ phase: "reconnecting", error: reasonText });
          const delay = reconnectAttempts * 1500;
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            const saved = options.auth.getOutgoingToken(target.id);
            if (!saved || manualDisconnect) {
              setState({ phase: "disconnected", target: null, error: reasonText });
              return;
            }
            void openSocket(target, saved.token).catch((err) => {
              connectLog.warn("Connect 重连失败:", err);
            });
          }, delay);
          reconnectTimer.unref?.();
        } else {
          setState({ phase: "disconnected", target: null, error: reasonText });
        }
      });

      socket.on("error", (err) => {
        lastSocketError = describeConnectNetworkError(targetLabel, err);
        connectLog.warn(`Connect WS 客户端错误 (${targetLabel}):`, err.message);
      });
    });

  /** 主动断开当前远端会话 */
  const disconnect = async (): Promise<void> => {
    manualDisconnect = true;
    clearTimers("Disconnected");
    const socket = ws;
    ws = null;
    if (socket) {
      try {
        socket.close(1000, "user disconnect");
      } catch {}
    }
    lastStateSeq = -1;
    setState({ phase: "disconnected", target: null, snapshot: null, error: null });
  };

  /** 连接到已配对的远端设备 */
  const connectToDevice = async (device: ConnectDiscoveredDevice): Promise<ConnectClientState> => {
    const token = requireToken(device);
    await disconnect();
    manualDisconnect = false;
    reconnectAttempts = 0;
    setState({ phase: "connecting", target: device, error: null });
    return openSocket(device, token);
  };

  /** 发送控制指令并等待 ack */
  const sendCommand = (
    command: ConnectCommandPayload,
  ): Promise<{ ok: boolean; error?: string; data?: unknown }> => {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.resolve({ ok: false, error: "Not connected to remote device" });
    }
    const cmdId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingCommands.delete(cmdId);
        resolve({ ok: false, error: "Command timed out" });
      }, COMMAND_TIMEOUT_MS);
      pendingCommands.set(cmdId, { resolve, timer });
      const sent = sendFrame({ type: "cmd", cmdId, ...command } as ConnectWsClientMessage);
      if (!sent) {
        clearTimeout(timer);
        pendingCommands.delete(cmdId);
        resolve({ ok: false, error: "Failed to send command" });
      }
    });
  };

  /** 查询设备 /connect/v1/info */
  const fetchDeviceInfo = (host: string, port: number): Promise<ConnectDeviceInfo> =>
    requestJson<ConnectDeviceInfo>(`${baseUrl(host, port)}/info`);

  /** 路径 A：向目标设备发起配对请求 */
  const requestPair = (device: ConnectDiscoveredDevice): Promise<ConnectPairRequestResponse> => {
    const self = options.getSelfIdentity();
    return requestJson<ConnectPairRequestResponse>(
      `${baseUrl(device.host, device.port)}/pair/request`,
      {
        method: "POST",
        body: JSON.stringify({
          clientId: self.clientId,
          clientName: self.clientName,
          clientType: "desktop",
        }),
      },
    );
  };

  /**
   * 配对或重连成功后向对端静默交换独立反向 Bearer Token，建立双向信任
   * 对端未开启服务或为旧版不支持该端点时静默忽略，不阻断主流程
   */
  const offerReciprocalTrust = async (
    peer: {
      id: string;
      name: string;
      type: ConnectDiscoveredDevice["type"];
      host: string;
      port: number;
    },
    tokenForPeer: string,
  ): Promise<void> => {
    const selfPort = options.getSelfIdentity().clientPort;
    const selfInfo = options.getSelfInfo?.();
    if (!selfPort || !selfInfo) return;
    const reverseToken = options.auth.issueTokenForPeer({
      id: peer.id,
      name: peer.name,
      type: peer.type,
    });
    try {
      await requestJson<{ ok: boolean }>(
        `${baseUrl(peer.host, peer.port)}/pair/reciprocal`,
        {
          method: "POST",
          body: JSON.stringify({
            token: reverseToken,
            port: selfPort,
            device: {
              id: selfInfo.id,
              name: selfInfo.name,
              type: selfInfo.type,
              protocolVersion: selfInfo.protocolVersion,
              appVersion: selfInfo.appVersion,
              authRequired: selfInfo.authRequired,
            },
          }),
        },
        tokenForPeer,
      );
    } catch {
      // 对端为旧版本或暂不可达时静默忽略
    }
  };

  /** 路径 A：轮询目标设备的审批结果，通过后保存 Token 并自动交换双向信任 */
  const confirmPairRequest = async (
    device: ConnectDiscoveredDevice,
    requestId: string,
  ): Promise<ConnectPairConfirmResponse> => {
    const self = options.getSelfIdentity();
    const res = await requestJson<ConnectPairConfirmResponse>(
      `${baseUrl(device.host, device.port)}/pair/confirm`,
      {
        method: "POST",
        body: JSON.stringify({ requestId, clientId: self.clientId }),
      },
    );
    if (res.status === "approved") {
      options.auth.saveOutgoingToken({
        deviceId: res.device.id,
        deviceName: res.device.name,
        host: device.host,
        port: device.port,
        token: res.token,
        pairedAt: Date.now(),
      });
      options.onOutgoingPaired?.({
        id: res.device.id,
        name: res.device.name,
        type: res.device.type,
        host: device.host,
        port: device.port,
        protocolVersion: res.device.protocolVersion,
        authRequired: res.device.authRequired,
        lastSeenAt: Date.now(),
        paired: true,
        online: true,
      });
      void offerReciprocalTrust(
        {
          id: res.device.id,
          name: res.device.name,
          type: res.device.type,
          host: device.host,
          port: device.port,
        },
        res.token,
      );
    }
    return res;
  };

  /** 路径 B：使用 6 位配对码完成配对并保存 Token，同时自动交换双向信任 */
  const pairWithCode = async (
    input: ConnectPairWithCodeInput,
  ): Promise<ConnectPairConfirmResponse> => {
    const normalized = parseConnectHost(input.host);
    if (!normalized) throw new Error(`CONNECT_ERR:INVALID_HOST:${input.host}`);
    const host = normalized.host;
    const port = normalized.port ?? input.port;
    const self = options.getSelfIdentity();
    const res = await requestJson<ConnectPairConfirmResponse>(
      `${baseUrl(host, port)}/pair/confirm`,
      {
        method: "POST",
        body: JSON.stringify({
          code: input.code,
          ...(input.requestId ? { requestId: input.requestId } : {}),
          clientId: self.clientId,
          clientName: self.clientName,
          clientType: "desktop",
        }),
      },
    );
    if (res.status === "approved") {
      options.auth.saveOutgoingToken({
        deviceId: res.device.id,
        deviceName: res.device.name,
        host,
        port,
        token: res.token,
        pairedAt: Date.now(),
      });
      options.onOutgoingPaired?.({
        id: res.device.id,
        name: res.device.name,
        type: res.device.type,
        host,
        port,
        protocolVersion: res.device.protocolVersion,
        authRequired: res.device.authRequired,
        lastSeenAt: Date.now(),
        paired: true,
        online: true,
      });
      void offerReciprocalTrust(
        {
          id: res.device.id,
          name: res.device.name,
          type: res.device.type,
          host,
          port,
        },
        res.token,
      );
    }
    return res;
  };

  /** 拉取当前远端状态快照 */
  const fetchRemoteState = (): Promise<ConnectStateSnapshot> => {
    const target = state.target;
    if (!target) return Promise.reject(new Error("Not connected"));
    return requestJson<ConnectStateSnapshot>(
      `${baseUrl(target.host, target.port)}/state`,
      {},
      requireToken(target),
    );
  };

  /** 拉取远端队列分页 */
  const fetchRemoteQueue = (offset = 0, limit = 100): Promise<ConnectQueueSnapshot> => {
    const target = state.target;
    if (!target) return Promise.reject(new Error("Not connected"));
    return requestJson<ConnectQueueSnapshot>(
      `${baseUrl(target.host, target.port)}/queue?offset=${offset}&limit=${limit}`,
      {},
      requireToken(target),
    );
  };

  /** 拉取远端歌词快照 */
  const fetchRemoteLyrics = (): Promise<ConnectLyricSnapshot> => {
    const target = state.target;
    if (!target) return Promise.reject(new Error("Not connected"));
    return requestJson<ConnectLyricSnapshot>(
      `${baseUrl(target.host, target.port)}/lyrics`,
      {},
      requireToken(target),
    );
  };

  return {
    getState: (): ConnectClientState => ({ ...state }),
    isConnected: (): boolean => state.phase === "connected",
    connectToDevice,
    disconnect,
    sendCommand,
    fetchDeviceInfo,
    requestPair,
    confirmPairRequest,
    pairWithCode,
    fetchRemoteState,
    fetchRemoteQueue,
    fetchRemoteLyrics,
  };
};
