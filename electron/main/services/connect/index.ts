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
import { createConnectDiscovery, getLanAddress } from "./discovery";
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
  ],
});

/** 从本机流媒体配置构建 serverId -> url 查找函数 */
const resolveLocalServerUrl = (serverId: string): string | undefined =>
  getStreamingConfig().servers.find((server) => server.id === serverId)?.url;

/** 构建权威播放状态锚点快照 */
const buildStateSnapshot = (): ConnectStateSnapshot => {
  const status = playerControl.getStatus();
  const light = nowPlaying.lightSnapshot();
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
  };
};

/** 认证与信任设备管理器 */
const authManager = createConnectAuthManager(path.join(configDir, "connect.json"), {
  getSelfInfo,
  onPairRequest: (event) => broadcast("connect:pairRequest", event),
  onPairRequestClosed: (requestId) => broadcast("connect:pairRequestClosed", requestId),
  onTrustedDevicesChanged: (devices) => broadcast("connect:trustedDevices", enrichTrusted(devices)),
  onDeviceRevoked: (deviceId) => wsHub.kickDevice(deviceId),
});

/** 附加在线状态的已信任设备列表 */
const enrichTrusted = (devices?: ConnectTrustedDevice[]): ConnectTrustedDevice[] => {
  const online = wsHub.getOnlineClientIds();
  return (devices ?? authManager.listTrustedDevices(online)).map((item) => ({
    ...item,
    online: online.has(item.id),
  }));
};

/** 推送运行状态到渲染层 */
const publishStatus = (): void => {
  broadcast("connect:status", getConnectStatus());
  broadcast("connect:trustedDevices", enrichTrusted());
};

/** 标记发现设备是否已配对 */
const enrichDiscovered = (devices: ConnectDiscoveredDevice[]): ConnectDiscoveredDevice[] =>
  devices.map((device) => ({
    ...device,
    paired: authManager.isOutgoingPaired(device.id),
  }));

/** WS 会话集线器 */
const wsHub = createConnectWsHub({
  auth: authManager,
  player: playerControl,
  getSelfInfo,
  buildStateSnapshot,
  getStreamingServers: () => getStreamingConfig().servers,
  onClientsChanged: publishStatus,
});

/** mDNS 发现与广播 */
const discovery = createConnectDiscovery({
  getSelfInfo: () => (runningServer ? getSelfInfo() : null),
  onDevicesChanged: (devices) => broadcast("connect:devices", enrichDiscovered(devices)),
});

/** 控制端客户端 */
export const connectClient = createConnectClient({
  auth: authManager,
  getSelfIdentity: () => ({
    clientId: authManager.getDeviceId(),
    clientName: getDeviceName(),
  }),
  onStateChanged: (state: ConnectClientState) => broadcast("connect:clientState", state),
  onRemoteEvent: (event) => broadcast("connect:remoteEvent", event),
});

/** 读取 Connect 服务运行时状态 */
export const getConnectStatus = (): ConnectServerStatus => ({
  listening: runningServer !== null,
  host: runningHost,
  port: runningPort,
  deviceId: authManager.getDeviceId(),
  deviceName: getDeviceName(),
  connectedClients: wsHub.getClientCount(),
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
    });

    app.route("/connect/v1", routes);
    app.get(
      "/connect/ws",
      upgradeWebSocket(() => wsHub.createHandlers()),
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

/** 启动常驻局域网 mDNS 浏览扫描（独立于本机被控服务开关） */
export const startConnectDiscovery = async (): Promise<void> => {
  await discovery.start(runningServer !== null);
  broadcast("connect:status", getConnectStatus());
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

/** 获取当前已发现的局域网设备 */
export const getDiscoveredDevices = (): ConnectDiscoveredDevice[] =>
  enrichDiscovered(discovery.getDevices());

/** 主动刷新局域网 mDNS 发现 */
export const refreshConnectDiscovery = async (): Promise<ConnectDiscoveredDevice[]> => {
  if (!discovery.isAdvertising()) {
    await discovery.start(runningServer !== null);
  }
  discovery.browse();
  return getDiscoveredDevices();
};

/** 读取已信任设备列表 */
export const getTrustedDevices = (): ConnectTrustedDevice[] => enrichTrusted();

/** 吊销已信任设备并立即踢下线活跃 WS */
export const revokeTrustedDevice = (deviceId: string): void => {
  authManager.revokeDevice(deviceId);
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
