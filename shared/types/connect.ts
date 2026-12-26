import type { LyricLine } from "lyric-kit";
import type { LyricData } from "./lyrics";
import type { PersonalFmOptions } from "./platform/netease";
import type { PlaybackContext, PlayerState, RepeatMode, ShuffleMode, Track } from "./player";

/** Connect 协议主版本 */
export const CONNECT_PROTOCOL_VERSION = 1;

/** Connect mDNS 服务类型 */
export const CONNECT_MDNS_SERVICE_TYPE = "_splayer-connect._tcp.local.";

/** Connect 子网 UDP 广播信标端口（避开系统 5353 mDNS 争用） */
export const CONNECT_UDP_BROADCAST_PORT = 14561;

/** 单次替换队列最大曲目数量 */
export const CONNECT_MAX_QUEUE_LENGTH = 2000;

/** 配对码与确认弹窗有效期（毫秒） */
export const CONNECT_PAIR_TTL_MS = 60_000;

/** 配对码连续错误上限 */
export const CONNECT_MAX_PAIR_ATTEMPTS = 5;

/** WebSocket 首帧鉴权超时（毫秒） */
export const CONNECT_WS_AUTH_TIMEOUT_MS = 5_000;

/** WebSocket 认证失败或超时关闭码 */
export const CONNECT_WS_CLOSE_UNAUTHORIZED = 4001;

/** WebSocket 对端正在控制其他设备时拒绝入站连接的关闭码 */
export const CONNECT_WS_CLOSE_BUSY = 4002;

/** Connect 设备类型 */
export type ConnectDeviceType = "desktop" | "web" | "mobile";

/** Connect 设备基础信息 */
export interface ConnectDeviceInfo {
  /** 设备唯一标识 */
  id: string;
  /** 设备显示名称 */
  name: string;
  /** 设备类型 */
  type: ConnectDeviceType;
  /** 协议版本 */
  protocolVersion: number;
  /** 应用版本 */
  appVersion: string;
  /** HTTP/WS 服务端口 */
  port: number;
  /** 是否要求鉴权 */
  authRequired: boolean;
  /** 支持的指令能力 */
  capabilities?: string[];
}

/** 局域网发现的 Connect 设备 */
export interface ConnectDiscoveredDevice {
  /** 设备唯一标识 */
  id: string;
  /** 设备显示名称 */
  name: string;
  /** 设备类型 */
  type: ConnectDeviceType;
  /** 局域网 IPv4 地址 */
  host: string;
  /** 服务端口 */
  port: number;
  /** 协议版本 */
  protocolVersion: number;
  /** 是否要求鉴权 */
  authRequired: boolean;
  /** 最近发现时间戳（毫秒） */
  lastSeenAt: number;
  /** 是否为已配对设备 */
  paired?: boolean;
  /** 当前是否在线（实时发现或最近探测可达） */
  online?: boolean;
  /** 最近已知播放状态（如已拉取 /info 或已连接） */
  playbackState?: PlayerState;
}

/** 配对信任方向：bidirectional=mutual，incoming=仅对方可控本机，outgoing=仅本机可控对方 */
export type ConnectTrustDirection = "mutual" | "incoming" | "outgoing";

/** 已信任/已配对设备元数据（仅保存摘要，不含明文 Token） */
export interface ConnectTrustedDevice {
  /** 设备唯一标识 */
  id: string;
  /** 设备显示名称 */
  name: string;
  /** 设备类型 */
  type: ConnectDeviceType;
  /** 首次配对时间（毫秒） */
  pairedAt: number;
  /** 最近活跃时间（毫秒） */
  lastSeenAt: number;
  /** 信任方向（合并入站与出站后标记） */
  direction?: ConnectTrustDirection;
  /** 最近已知地址（出站配对记录提供） */
  host?: string;
  /** 最近已知端口（出站配对记录提供） */
  port?: number;
  /** 是否当前在线 */
  online?: boolean;
}

/** 跨机传输的轻量曲目，流媒体附带规范化服务器地址用于同源映射 */
export interface ConnectTrack extends Track {
  /** 规范化后的流媒体服务器地址（仅 source === 'streaming' 时附带） */
  serverUrl?: string;
}

/** 权威播放状态锚点快照，不推送高频 position */
export interface ConnectStateSnapshot {
  /** 单调递增状态序号，用于丢弃乱序包 */
  stateSeq: number;
  /** 队列版本号，变更时递增 */
  queueVersion: number;
  /** 当前播放状态 */
  state: PlayerState;
  /** 锚点时刻播放位置（毫秒） */
  positionMs: number;
  /** 当前曲目总时长（毫秒） */
  durationMs: number;
  /** 锚点成立的播放端墙钟时间戳（毫秒） */
  anchorServerMs: number;
  /** 当前播放倍速 */
  speed: number;
  /** 播放端音量（0..1） */
  volume: number;
  /** 循环模式 */
  repeat: RepeatMode;
  /** 随机模式 */
  shuffle: ShuffleMode;
  /** 当前队列索引，无当前项时为 -1 */
  currentIndex: number;
  /** 当前曲目轻量信息 */
  track: ConnectTrack | null;
  /** 当前曲目是否已喜欢 */
  liked: boolean;
  /** 当前曲目是否有可用歌词 */
  lyricAvailable: boolean;
  /** 当前曲目歌词偏移（毫秒） */
  lyricOffsetMs: number;
  /** 是否处于心动模式 */
  heartMode?: boolean;
  /** 是否处于私人 FM 模式 */
  fmMode?: boolean;
  /** 私人 FM 模式选项 */
  fmOptions?: PersonalFmOptions;
}

/** Connect 队列分页快照 */
export interface ConnectQueueSnapshot {
  /** 队列版本号 */
  queueVersion: number;
  /** 当前页曲目列表 */
  tracks: ConnectTrack[];
  /** 队列总曲目数 */
  total: number;
  /** 当前队列索引，无当前项时为 -1 */
  currentIndex: number;
  /** 起始偏移 */
  offset: number;
}

/** Connect 歌词快照 */
export interface ConnectLyricSnapshot {
  /** 所属曲目 ID */
  trackId: string | null;
  /** 解析后的歌词行 */
  lyric: LyricLine[];
  /** 歌词源元数据 */
  source: LyricData;
  /** 歌词偏移（毫秒） */
  lyricOffsetMs: number;
}

/** 不可跨机播放原因 */
export type ConnectTrackUnavailableReason =
  "local" | "streaming_unmatched" | "platform_unavailable" | "no_permission" | "failed";

/** 曲目不可用事件数据 */
export interface ConnectTrackUnavailableEvent {
  /** 曲目 ID */
  trackId: string;
  /** 曲目标题 */
  title: string;
  /** 不可用原因 */
  reason: ConnectTrackUnavailableReason;
  /** 附加说明 */
  message?: string;
  /** 是否已自动跳至下一首 */
  skipped?: boolean;
}

/** B 端收到的路径 A 配对请求 */
export interface ConnectPairRequestEvent {
  /** 请求唯一标识 */
  requestId: string;
  /** 发起端设备 ID */
  clientId: string;
  /** 发起端设备名称 */
  clientName: string;
  /** 发起端设备类型 */
  clientType: ConnectDeviceType;
  /** 6 位核对码 */
  verifyCode: string;
  /** 过期时间戳（毫秒） */
  expiresAt: number;
}

/** B 端生成的路径 B 配对码与二维码信息 */
export interface ConnectPairCodeInfo {
  /** 6 位配对码 */
  code: string;
  /** 二维码载荷 URI */
  qrPayload: string;
  /** 过期时间戳（毫秒） */
  expiresAt: number;
  /** 剩余可尝试次数 */
  remainingAttempts: number;
  /** 局域网地址 */
  host: string;
  /** 监听端口 */
  port: number;
}

/** 路径 A 发起配对响应（6 位核对码仅在对端弹窗显示，不回传给发起端） */
export interface ConnectPairRequestResponse {
  /** 请求唯一标识 */
  requestId: string;
  /** 过期时间戳（毫秒） */
  expiresAt: number;
}

/** 配对确认结果 */
export type ConnectPairConfirmResponse =
  | { status: "pending"; expiresAt: number }
  | { status: "approved"; token: string; device: ConnectDeviceInfo }
  | { status: "rejected" }
  | { status: "expired" }
  | { status: "invalid"; remainingAttempts: number }
  | { status: "locked" };

/** 当前正在控制本机的远端控制端信息 */
export interface ConnectConnectedController {
  /** 控制端设备 ID */
  id: string;
  /** 控制端显示名称 */
  name: string;
  /** 控制端设备类型 */
  type: ConnectDeviceType;
  /** 控制端 IPv4 地址（若可提取） */
  host?: string;
  /** 控制端 Connect 服务端口（若控制端已开启） */
  port?: number;
  /** 建连认证时间戳（毫秒） */
  connectedAt: number;
}

/** Connect 服务运行时状态 */
export interface ConnectServerStatus {
  /** 是否正在监听 */
  listening: boolean;
  /** 展示用局域网地址 */
  host: string | null;
  /** 实际监听端口 */
  port: number | null;
  /** 本机设备 ID */
  deviceId: string;
  /** 本机设备名称 */
  deviceName: string;
  /** 在线已认证控制端数量 */
  connectedClients: number;
  /** 当前控制本机的已认证控制端列表 */
  controllers?: ConnectConnectedController[];
  /** 是否正在广播 mDNS */
  advertising: boolean;
  /** 上次启动失败错误 */
  error: { code: string; message: string } | null;
}

/** 控制端连接状态 */
export type ConnectSessionPhase = "disconnected" | "connecting" | "connected" | "reconnecting";

/** 控制端远端会话状态 */
export interface ConnectClientState {
  /** 连接阶段 */
  phase: ConnectSessionPhase;
  /** 当前连接的远端设备 */
  target: ConnectDiscoveredDevice | null;
  /** 估算的远端与本地时钟差（serverMs - localMs） */
  clockOffsetMs: number;
  /** 最新权威状态快照 */
  snapshot: ConnectStateSnapshot | null;
  /** 最近一次错误消息 */
  error: string | null;
}

/** Connect 支持的播放控制指令名 */
export type ConnectCommandAction =
  | "play"
  | "pause"
  | "stop"
  | "next"
  | "prev"
  | "seek"
  | "setVolume"
  | "setPlayMode"
  | "toggleLike"
  | "playTrack"
  | "replaceQueue"
  | "playAtIndex"
  | "addToQueue"
  | "removeFromQueue"
  | "moveQueueItem"
  | "clearQueue"
  | "playHeartMode"
  | "exitHeartMode"
  | "playPersonalFm"
  | "dislikeFm";

/** 客户端发送到服务端的 WS 消息 */
export type ConnectWsClientMessage =
  | {
      type: "auth";
      token: string;
      clientId: string;
      clientName: string;
      clientType: ConnectDeviceType;
      /** 控制端自身 Connect 服务端口（若已启用，供被控端反转连接） */
      clientPort?: number;
    }
  | {
      type: "ping";
      clientTimeMs: number;
    }
  | ConnectWsCommandMessage;

/** 播放控制命令载荷 */
export type ConnectCommandPayload =
  | { action: "play" }
  | { action: "pause" }
  | { action: "stop" }
  | { action: "next" }
  | { action: "prev" }
  | { action: "toggleLike" }
  | { action: "clearQueue" }
  | { action: "seek"; positionMs: number }
  | { action: "setVolume"; volume: number }
  | { action: "setPlayMode"; repeat?: RepeatMode; shuffle?: ShuffleMode }
  | { action: "playTrack"; track: ConnectTrack; context?: PlaybackContext }
  | {
      action: "replaceQueue";
      tracks: ConnectTrack[];
      startIndex?: number;
      positionMs?: number;
      autoPlay?: boolean;
      context?: PlaybackContext;
    }
  | { action: "playAtIndex"; index: number }
  | {
      action: "addToQueue";
      tracks: ConnectTrack[];
      position: "next" | "end";
      context?: PlaybackContext;
    }
  | { action: "removeFromQueue"; index: number }
  | { action: "moveQueueItem"; fromIndex: number; toIndex: number }
  | {
      action: "playHeartMode";
      tracks?: ConnectTrack[];
      seedId?: string;
      startIndex?: number;
      positionMs?: number;
      context?: PlaybackContext;
    }
  | { action: "exitHeartMode" }
  | { action: "playPersonalFm"; options?: PersonalFmOptions }
  | { action: "dislikeFm" };

/** 客户端 WS 命令帧 */
export type ConnectWsCommandMessage = {
  type: "cmd";
  cmdId: string;
} & ConnectCommandPayload;

/** 服务端发送到客户端的 WS 消息 */
export type ConnectWsServerMessage =
  | { type: "authOk"; device: ConnectDeviceInfo; serverTimeMs: number }
  | { type: "authError"; error: string }
  | { type: "sessionReleased"; reason: "reverse" | "disconnect" }
  | { type: "pong"; clientTimeMs: number; serverTimeMs: number }
  | { type: "ack"; cmdId: string; ok: boolean; error?: string; data?: unknown }
  | { type: "stateSync"; snapshot: ConnectStateSnapshot }
  | { type: "queueChanged"; queueVersion: number; total: number; currentIndex: number }
  | {
      type: "lyricChanged";
      trackId: string | null;
      available: boolean;
      lyricOffsetMs: number;
    }
  | ({ type: "trackUnavailable" } & ConnectTrackUnavailableEvent);

/** 配对设备凭据（仅控制端主进程持久化） */
export interface ConnectOutgoingToken {
  /** 远端设备 ID */
  deviceId: string;
  /** 远端设备名称 */
  deviceName: string;
  /** 最近已知地址 */
  host: string;
  /** 最近已知端口 */
  port: number;
  /** Bearer Token（控制端连接远端所需） */
  token: string;
  /** 配对时间戳（毫秒） */
  pairedAt: number;
}

/** 渲染层发起的配对确认参数 */
export interface ConnectPairWithCodeInput {
  host: string;
  port: number;
  code: string;
  /** 关联的握手请求 ID（从设备列表点击未配对设备发起时携带） */
  requestId?: string;
}

/** Connect 事件推送载荷，供 IPC 与 preload 共享 */
export interface ConnectApi {
  getStatus: () => Promise<ConnectServerStatus>;
  restart: () => Promise<ConnectServerStatus>;
  getDevices: () => Promise<ConnectDiscoveredDevice[]>;
  refreshDiscovery: (force?: boolean) => Promise<ConnectDiscoveredDevice[]>;
  getTrustedDevices: () => Promise<ConnectTrustedDevice[]>;
  revokeDevice: (deviceId: string) => Promise<void>;
  releaseController: (deviceId: string, reason?: "reverse" | "disconnect") => Promise<void>;
  generatePairCode: () => Promise<ConnectPairCodeInfo>;
  cancelPairCode: () => Promise<void>;
  respondPairRequest: (requestId: string, approved: boolean) => Promise<void>;
  requestPair: (device: ConnectDiscoveredDevice) => Promise<ConnectPairRequestResponse>;
  confirmPairRequest: (
    device: ConnectDiscoveredDevice,
    requestId: string,
  ) => Promise<ConnectPairConfirmResponse>;
  pairWithCode: (input: ConnectPairWithCodeInput) => Promise<ConnectPairConfirmResponse>;
  connectToDevice: (device: ConnectDiscoveredDevice) => Promise<ConnectClientState>;
  disconnect: () => Promise<void>;
  getClientState: () => Promise<ConnectClientState>;
  sendCommand: (
    command: ConnectCommandPayload,
  ) => Promise<{ ok: boolean; error?: string; data?: unknown }>;
  fetchRemoteQueue: (offset?: number, limit?: number) => Promise<ConnectQueueSnapshot>;
  fetchRemoteLyrics: () => Promise<ConnectLyricSnapshot>;
  fetchRemoteState: () => Promise<ConnectStateSnapshot>;
  fetchDeviceInfo: (host: string, port: number) => Promise<ConnectDeviceInfo>;
  reportTrackUnavailable: (event: ConnectTrackUnavailableEvent) => void;
  notifyQueueChanged: (total: number, currentIndex: number) => void;
  onStatus: (callback: (status: ConnectServerStatus) => void) => () => void;
  onDevicesChanged: (callback: (devices: ConnectDiscoveredDevice[]) => void) => () => void;
  onTrustedDevicesChanged: (callback: (devices: ConnectTrustedDevice[]) => void) => () => void;
  onPairRequest: (callback: (event: ConnectPairRequestEvent) => void) => () => void;
  onPairRequestClosed: (callback: (requestId: string) => void) => () => void;
  onClientState: (callback: (state: ConnectClientState) => void) => () => void;
  onRemoteEvent: (callback: (event: ConnectWsServerMessage) => void) => () => void;
}
