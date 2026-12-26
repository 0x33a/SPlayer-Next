import { z } from "zod/v4";
import type { WSContext } from "hono/ws";
import {
  CONNECT_MAX_QUEUE_LENGTH,
  CONNECT_WS_AUTH_TIMEOUT_MS,
  CONNECT_WS_CLOSE_BUSY,
  CONNECT_WS_CLOSE_UNAUTHORIZED,
  type ConnectConnectedController,
  type ConnectDeviceInfo,
  type ConnectDeviceType,
  type ConnectStateSnapshot,
  type ConnectTrack,
  type ConnectTrackUnavailableEvent,
  type ConnectWsServerMessage,
} from "@shared/types/connect";
import type { PlaybackContext, RepeatMode, ShuffleMode, Track } from "@shared/types/player";
import type { PersonalFmOptions } from "@shared/types/platform/netease";
import { connectLog } from "@main/utils/logger";
import type { ConnectAuthManager } from "./auth";
import { remapIncomingTrack } from "./trackCodec";

/** 可传输的曲目校验规则（支持流媒体附加 serverUrl，禁止超过合理长度） */
export const connectTrackSchema = z.looseObject({
  id: z.string().min(1).max(512),
  source: z.enum(["local", "streaming", "plugin", "netease", "qqmusic", "kugou"]),
  title: z.string().max(512),
  artists: z.array(z.looseObject({ name: z.string().max(256) })).max(50),
  duration: z.number().finite().nonnegative(),
  serverUrl: z.string().max(512).optional(),
  originalId: z.string().max(512).optional(),
  plugin: z
    .object({
      pluginId: z.string().min(1),
      source: z.string().min(1),
      musicInfo: z.looseObject({ id: z.string().min(1), name: z.string() }),
    })
    .optional(),
});

/** 播放来源上下文校验规则 */
const playbackContextSchema = z.object({
  provider: z.enum(["local", "streaming", "plugin", "netease", "qqmusic", "kugou"]).optional(),
  originId: z.string().max(256),
  originType: z.enum(["track", "playlist", "album", "artist", "radio", "page"]),
  originName: z.string().max(256).optional(),
});

/** 私人 FM 选项校验规则 */
const personalFmOptionsSchema = z.object({
  mode: z.enum(["DEFAULT", "FAMILIAR", "EXPLORE", "SCENE_RCMD"]).optional(),
  submode: z.string().max(64).optional(),
  limit: z.number().int().min(1).max(20).optional(),
});

const authFrameSchema = z.object({
  type: z.literal("auth"),
  token: z.string().min(1).max(512),
  clientId: z.string().min(1).max(128),
  clientName: z.string().min(1).max(128),
  clientType: z.enum(["desktop", "web", "mobile"]),
  clientPort: z.number().int().min(1).max(65535).optional(),
});

const pingFrameSchema = z.object({
  type: z.literal("ping"),
  clientTimeMs: z.number().finite(),
});

const commandFrameSchema = z.discriminatedUnion("action", [
  z.object({
    type: z.literal("cmd"),
    cmdId: z.string().min(1).max(128),
    action: z.literal("play"),
  }),
  z.object({
    type: z.literal("cmd"),
    cmdId: z.string().min(1).max(128),
    action: z.literal("pause"),
  }),
  z.object({
    type: z.literal("cmd"),
    cmdId: z.string().min(1).max(128),
    action: z.literal("stop"),
  }),
  z.object({
    type: z.literal("cmd"),
    cmdId: z.string().min(1).max(128),
    action: z.literal("next"),
  }),
  z.object({
    type: z.literal("cmd"),
    cmdId: z.string().min(1).max(128),
    action: z.literal("prev"),
  }),
  z.object({
    type: z.literal("cmd"),
    cmdId: z.string().min(1).max(128),
    action: z.literal("toggleLike"),
  }),
  z.object({
    type: z.literal("cmd"),
    cmdId: z.string().min(1).max(128),
    action: z.literal("clearQueue"),
  }),
  z.object({
    type: z.literal("cmd"),
    cmdId: z.string().min(1).max(128),
    action: z.literal("seek"),
    positionMs: z.number().finite().nonnegative(),
  }),
  z.object({
    type: z.literal("cmd"),
    cmdId: z.string().min(1).max(128),
    action: z.literal("setVolume"),
    volume: z.number().finite().min(0).max(1),
  }),
  z.object({
    type: z.literal("cmd"),
    cmdId: z.string().min(1).max(128),
    action: z.literal("setPlayMode"),
    repeat: z.enum(["list", "one"]).optional(),
    shuffle: z.enum(["off", "on"]).optional(),
  }),
  z.object({
    type: z.literal("cmd"),
    cmdId: z.string().min(1).max(128),
    action: z.literal("playTrack"),
    track: connectTrackSchema,
    context: playbackContextSchema.optional(),
  }),
  z.object({
    type: z.literal("cmd"),
    cmdId: z.string().min(1).max(128),
    action: z.literal("replaceQueue"),
    tracks: z.array(connectTrackSchema).max(CONNECT_MAX_QUEUE_LENGTH),
    startIndex: z.number().int().min(-1).optional(),
    positionMs: z.number().finite().nonnegative().optional(),
    autoPlay: z.boolean().optional(),
    context: playbackContextSchema.optional(),
  }),
  z.object({
    type: z.literal("cmd"),
    cmdId: z.string().min(1).max(128),
    action: z.literal("playAtIndex"),
    index: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("cmd"),
    cmdId: z.string().min(1).max(128),
    action: z.literal("addToQueue"),
    tracks: z.array(connectTrackSchema).min(1).max(CONNECT_MAX_QUEUE_LENGTH),
    position: z.enum(["next", "end"]),
    context: playbackContextSchema.optional(),
  }),
  z.object({
    type: z.literal("cmd"),
    cmdId: z.string().min(1).max(128),
    action: z.literal("removeFromQueue"),
    index: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("cmd"),
    cmdId: z.string().min(1).max(128),
    action: z.literal("moveQueueItem"),
    fromIndex: z.number().int().nonnegative(),
    toIndex: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("cmd"),
    cmdId: z.string().min(1).max(128),
    action: z.literal("playHeartMode"),
    tracks: z.array(connectTrackSchema).max(CONNECT_MAX_QUEUE_LENGTH).optional(),
    seedId: z.string().max(128).optional(),
    startIndex: z.number().int().min(-1).optional(),
    positionMs: z.number().finite().nonnegative().optional(),
    context: playbackContextSchema.optional(),
  }),
  z.object({
    type: z.literal("cmd"),
    cmdId: z.string().min(1).max(128),
    action: z.literal("exitHeartMode"),
  }),
  z.object({
    type: z.literal("cmd"),
    cmdId: z.string().min(1).max(128),
    action: z.literal("playPersonalFm"),
    options: personalFmOptionsSchema.optional(),
  }),
  z.object({
    type: z.literal("cmd"),
    cmdId: z.string().min(1).max(128),
    action: z.literal("dislikeFm"),
  }),
]);

/** 播放端执行依赖 */
export interface ConnectPlayerAdapter {
  play: () => void | Promise<void>;
  pause: () => void | Promise<void>;
  stop: () => void | Promise<void>;
  next: () => void | Promise<void>;
  prev: () => void | Promise<void>;
  toggleLike: () => void | Promise<void>;
  seek: (positionMs: number) => Promise<void>;
  setVolume: (volume: number) => void;
  setRepeat: (mode: RepeatMode) => void;
  setShuffle: (mode: ShuffleMode) => void;
  playTrack: (track: Track, context?: PlaybackContext) => void | Promise<void>;
  replaceQueue: (payload: {
    tracks: Track[];
    startIndex?: number;
    positionMs?: number;
    autoPlay?: boolean;
    context?: PlaybackContext;
  }) => Promise<{ ok: boolean; error?: string }>;
  playAtIndex: (index: number) => void | Promise<void>;
  addToQueue: (tracks: Track[], position: "next" | "end", context?: PlaybackContext) => void;
  removeFromQueue: (index: number) => void;
  moveQueueItem: (fromIndex: number, toIndex: number) => void;
  clearQueue: () => void;
  playHeartMode: (payload: {
    tracks?: Track[];
    seedId?: string;
    startIndex?: number;
    positionMs?: number;
    context?: PlaybackContext;
  }) => Promise<{ ok: boolean; error?: string }>;
  exitHeartMode: () => void | Promise<void>;
  playPersonalFm: (options?: PersonalFmOptions) => Promise<{ ok: boolean; error?: string }>;
  dislikeFm: () => Promise<{ ok: boolean; error?: string }>;
}

/** WS 集线器依赖 */
export interface ConnectWsHubDeps {
  auth: ConnectAuthManager;
  player: ConnectPlayerAdapter;
  getSelfInfo: () => ConnectDeviceInfo;
  buildStateSnapshot: () => ConnectStateSnapshot;
  getStreamingServers: () => ReadonlyArray<{ id: string; url: string; mediaRevision?: number }>;
  /** 校验是否允许接受来自指定设备的入站控制会话（用于防止互控环路） */
  canAcceptController?: (deviceId: string) => { ok: boolean; error?: string };
  onClientsChanged?: () => void;
}

interface AuthenticatedClient {
  ws: WSContext;
  deviceId: string;
  name: string;
  type: ConnectDeviceType;
  host?: string;
  port?: number;
  connectedAt: number;
}

/** 创建 Connect WebSocket 会话集线器（与会话/传输层解耦，便于扩展多设备） */
export const createConnectWsHub = (
  deps: ConnectWsHubDeps,
  authTimeoutMs = CONNECT_WS_AUTH_TIMEOUT_MS,
) => {
  const authenticated = new Map<WSContext, AuthenticatedClient>();
  const pendingTimers = new Map<WSContext, NodeJS.Timeout>();

  /** 安全发送 JSON 帧 */
  const send = (ws: WSContext, message: ConnectWsServerMessage): void => {
    try {
      ws.send(JSON.stringify(message));
    } catch {
      cleanup(ws);
    }
  };

  /** 清理连接及鉴权计时器 */
  const cleanup = (ws: WSContext): void => {
    const timer = pendingTimers.get(ws);
    if (timer) {
      clearTimeout(timer);
      pendingTimers.delete(ws);
    }
    if (authenticated.delete(ws)) {
      deps.onClientsChanged?.();
    }
  };

  /** 广播消息给全部已认证控制端 */
  const broadcast = (message: ConnectWsServerMessage): void => {
    if (authenticated.size === 0) return;
    const payload = JSON.stringify(message);
    for (const ws of authenticated.keys()) {
      try {
        ws.send(payload);
      } catch {
        cleanup(ws);
      }
    }
  };

  /** 返回当前在线已认证控制端 ID 集合 */
  const getOnlineClientIds = (): Set<string> => {
    const ids = new Set<string>();
    for (const client of authenticated.values()) ids.add(client.deviceId);
    return ids;
  };

  /** 返回在线已认证控制端数量 */
  const getClientCount = (): number => authenticated.size;

  /** 返回当前在线已认证控制端信息列表（按 deviceId 去重） */
  const getConnectedControllers = (): ConnectConnectedController[] => {
    const map = new Map<string, ConnectConnectedController>();
    for (const client of authenticated.values()) {
      map.set(client.deviceId, {
        id: client.deviceId,
        name: client.name,
        type: client.type,
        ...(client.host ? { host: client.host } : {}),
        ...(client.port ? { port: client.port } : {}),
        connectedAt: client.connectedAt,
      });
    }
    return Array.from(map.values());
  };

  /**
   * 优雅释放指定控制端会话（如反转连接或主动断开），不触发吊销
   * @param deviceId - 目标控制端设备 ID
   * @param reason - 释放原因
   */
  const releaseDevice = (deviceId: string, reason: "reverse" | "disconnect"): void => {
    for (const [ws, client] of Array.from(authenticated.entries())) {
      if (client.deviceId !== deviceId) continue;
      send(ws, { type: "sessionReleased", reason });
      cleanup(ws);
      try {
        ws.close(1000, reason === "reverse" ? "session reversed" : "released by host");
      } catch {}
    }
  };

  /**
   * 立即踢下线指定已吊销设备的全部活跃 WS 连接
   * @param deviceId - 目标设备 ID
   */
  const kickDevice = (deviceId: string): void => {
    for (const [ws, client] of Array.from(authenticated.entries())) {
      if (client.deviceId !== deviceId) continue;
      send(ws, { type: "authError", error: "device revoked" });
      cleanup(ws);
      try {
        ws.close(CONNECT_WS_CLOSE_UNAUTHORIZED, "device revoked");
      } catch {}
    }
  };

  /** 断开全部连接 */
  const closeAll = (): void => {
    for (const timer of pendingTimers.values()) clearTimeout(timer);
    pendingTimers.clear();
    for (const ws of Array.from(authenticated.keys())) {
      try {
        ws.close(1001, "server shutting down");
      } catch {}
    }
    authenticated.clear();
    deps.onClientsChanged?.();
  };

  /** 映射并过滤单首入站曲目；若为不可映射的流媒体则回报不可用 */
  const mapTrack = (raw: z.infer<typeof connectTrackSchema>): Track | null => {
    if (raw.source === "plugin" && !raw.plugin) {
      broadcast({
        type: "trackUnavailable",
        trackId: raw.id,
        title: raw.title,
        reason: "platform_unavailable",
        message: "Missing plugin metadata",
      });
      return null;
    }
    const { track, unmatchedReason } = remapIncomingTrack(
      raw as ConnectTrack,
      deps.getStreamingServers(),
    );
    if (unmatchedReason) {
      broadcast({
        type: "trackUnavailable",
        trackId: track.id,
        title: track.title,
        reason: unmatchedReason,
      });
      return null;
    }
    return track;
  };

  /**
   * 过滤并映射批量入站曲目（跳过 local 与未匹配的流媒体，并同步调整起始索引）
   * @param tracks - 控制端发送的曲目列表
   * @param startIndex - 可选的起始播放索引
   */
  const filterIncomingTracks = (
    tracks: ReadonlyArray<Record<string, unknown>>,
    startIndex?: number,
  ): {
    mappedTracks: Track[];
    safeStart?: number;
    unavailable: ConnectTrackUnavailableEvent[];
  } => {
    const servers = deps.getStreamingServers();
    const mappedTracks: Track[] = [];
    let adjustedStartIndex = startIndex;
    const unavailable: ConnectTrackUnavailableEvent[] = [];

    for (let i = 0; i < tracks.length; i++) {
      const item = tracks[i] as unknown as ConnectTrack;
      if (item.source === "local") {
        unavailable.push({ trackId: item.id, title: item.title, reason: "local" });
        if (adjustedStartIndex !== undefined && i < adjustedStartIndex) {
          adjustedStartIndex -= 1;
        } else if (adjustedStartIndex === i) {
          // 目标曲目不可跨机时顺延到下一首可用曲目
          adjustedStartIndex = mappedTracks.length;
        }
        continue;
      }
      if (item.source === "plugin" && !item.plugin) {
        unavailable.push({
          trackId: item.id,
          title: item.title,
          reason: "platform_unavailable",
        });
        if (adjustedStartIndex !== undefined && i < adjustedStartIndex) {
          adjustedStartIndex -= 1;
        }
        continue;
      }
      const { track, unmatchedReason } = remapIncomingTrack(item, servers);
      if (unmatchedReason) {
        unavailable.push({ trackId: item.id, title: item.title, reason: unmatchedReason });
        if (adjustedStartIndex !== undefined && i < adjustedStartIndex) {
          adjustedStartIndex -= 1;
        }
        continue;
      }
      mappedTracks.push(track);
    }

    const safeStart =
      adjustedStartIndex !== undefined && mappedTracks.length > 0
        ? Math.max(0, Math.min(adjustedStartIndex, mappedTracks.length - 1))
        : undefined;
    return { mappedTracks, safeStart, unavailable };
  };

  /** 分发已认证控制端发送的控制指令 */
  const dispatchCommand = async (
    ws: WSContext,
    msg: z.infer<typeof commandFrameSchema>,
  ): Promise<void> => {
    const ack = (ok: boolean, error?: string, data?: unknown): void => {
      send(ws, {
        type: "ack",
        cmdId: msg.cmdId,
        ok,
        ...(error !== undefined ? { error } : {}),
        ...(data !== undefined ? { data } : {}),
      });
    };

    try {
      switch (msg.action) {
        case "play":
          await deps.player.play();
          return ack(true);
        case "pause":
          await deps.player.pause();
          return ack(true);
        case "stop":
          await deps.player.stop();
          return ack(true);
        case "next":
          await deps.player.next();
          return ack(true);
        case "prev":
          await deps.player.prev();
          return ack(true);
        case "toggleLike":
          await deps.player.toggleLike();
          return ack(true);
        case "clearQueue":
          deps.player.clearQueue();
          return ack(true);
        case "seek":
          await deps.player.seek(msg.positionMs);
          return ack(true);
        case "setVolume":
          deps.player.setVolume(msg.volume);
          return ack(true);
        case "setPlayMode":
          if (msg.repeat) deps.player.setRepeat(msg.repeat);
          if (msg.shuffle) deps.player.setShuffle(msg.shuffle);
          return ack(true);
        case "playTrack": {
          if (msg.track.source === "local") {
            const event: ConnectTrackUnavailableEvent = {
              trackId: msg.track.id,
              title: msg.track.title,
              reason: "local",
            };
            send(ws, { type: "trackUnavailable", ...event });
            return ack(false, "Local tracks cannot be streamed across devices");
          }
          const mapped = mapTrack(msg.track);
          if (!mapped) return ack(false, "Track is unavailable on target device");
          await deps.player.playTrack(mapped, msg.context);
          return ack(true);
        }
        case "replaceQueue": {
          const { mappedTracks, safeStart, unavailable } = filterIncomingTracks(
            msg.tracks,
            msg.startIndex,
          );

          if (mappedTracks.length === 0 && msg.tracks.length > 0) {
            for (const event of unavailable) {
              send(ws, { type: "trackUnavailable", ...event, skipped: false });
            }
            return ack(false, "No playable tracks available on target device");
          }

          const result = await deps.player.replaceQueue({
            tracks: mappedTracks,
            startIndex: safeStart,
            positionMs: msg.positionMs,
            autoPlay: msg.autoPlay,
            ...(msg.context ? { context: msg.context } : {}),
          });

          if (unavailable.length > 0) {
            for (const event of unavailable) {
              send(ws, { type: "trackUnavailable", ...event, skipped: true });
            }
          }
          return ack(result.ok, result.error, {
            acceptedCount: mappedTracks.length,
            skippedCount: unavailable.length,
          });
        }
        case "playHeartMode": {
          if (msg.tracks && msg.tracks.length > 0) {
            const { mappedTracks, safeStart, unavailable } = filterIncomingTracks(
              msg.tracks,
              msg.startIndex,
            );
            if (mappedTracks.length === 0) {
              for (const event of unavailable) {
                send(ws, { type: "trackUnavailable", ...event, skipped: false });
              }
              return ack(false, "No playable tracks available on target device");
            }
            const result = await deps.player.playHeartMode({
              tracks: mappedTracks,
              ...(msg.seedId ? { seedId: msg.seedId } : {}),
              startIndex: safeStart,
              positionMs: msg.positionMs,
              ...(msg.context ? { context: msg.context } : {}),
            });
            if (unavailable.length > 0) {
              for (const event of unavailable) {
                send(ws, { type: "trackUnavailable", ...event, skipped: true });
              }
            }
            return ack(result.ok, result.error, {
              acceptedCount: mappedTracks.length,
              skippedCount: unavailable.length,
            });
          }
          const result = await deps.player.playHeartMode({
            ...(msg.seedId ? { seedId: msg.seedId } : {}),
            ...(msg.context ? { context: msg.context } : {}),
          });
          return ack(result.ok, result.error);
        }
        case "exitHeartMode":
          await deps.player.exitHeartMode();
          return ack(true);
        case "playPersonalFm": {
          const result = await deps.player.playPersonalFm(
            msg.options as PersonalFmOptions | undefined,
          );
          return ack(result.ok, result.error);
        }
        case "dislikeFm": {
          const result = await deps.player.dislikeFm();
          return ack(result.ok, result.error);
        }
        case "playAtIndex":
          await deps.player.playAtIndex(msg.index);
          return ack(true);
        case "addToQueue": {
          const mapped = msg.tracks
            .filter((item) => {
              if (item.source === "local") {
                send(ws, {
                  type: "trackUnavailable",
                  trackId: item.id,
                  title: item.title,
                  reason: "local",
                });
                return false;
              }
              return true;
            })
            .map(mapTrack)
            .filter((item): item is Track => item !== null);
          if (mapped.length === 0) return ack(false, "No playable tracks to add");
          deps.player.addToQueue(mapped, msg.position, msg.context);
          return ack(true, undefined, { acceptedCount: mapped.length });
        }
        case "removeFromQueue":
          deps.player.removeFromQueue(msg.index);
          return ack(true);
        case "moveQueueItem":
          deps.player.moveQueueItem(msg.fromIndex, msg.toIndex);
          return ack(true);
      }
    } catch (error) {
      ack(false, error instanceof Error ? error.message : String(error));
    }
  };

  /**
   * 生成 Hono upgradeWebSocket 所需的事件处理器
   * @param remoteHost - 从底层 Socket 提取的控制端 IPv4 地址
   */
  const createHandlers = (remoteHost?: string) => ({
    onOpen(_evt: Event, ws: WSContext) {
      const timer = setTimeout(() => {
        if (authenticated.has(ws)) return;
        pendingTimers.delete(ws);
        send(ws, { type: "authError", error: "auth timeout" });
        try {
          ws.close(CONNECT_WS_CLOSE_UNAUTHORIZED, "auth timeout");
        } catch {}
      }, authTimeoutMs);
      pendingTimers.set(ws, timer);
    },
    async onMessage(evt: MessageEvent, ws: WSContext) {
      let parsed: unknown;
      try {
        const text = typeof evt.data === "string" ? evt.data : String(evt.data);
        parsed = JSON.parse(text);
      } catch {
        if (!authenticated.has(ws)) {
          send(ws, { type: "authError", error: "invalid json" });
          cleanup(ws);
          try {
            ws.close(CONNECT_WS_CLOSE_UNAUTHORIZED, "invalid json");
          } catch {}
        }
        return;
      }

      if (!authenticated.has(ws)) {
        const authResult = authFrameSchema.safeParse(parsed);
        if (!authResult.success) {
          send(ws, { type: "authError", error: "auth frame required" });
          cleanup(ws);
          try {
            ws.close(CONNECT_WS_CLOSE_UNAUTHORIZED, "auth frame required");
          } catch {}
          return;
        }
        const trusted = deps.auth.verifyToken(authResult.data.token);
        if (!trusted) {
          send(ws, { type: "authError", error: "invalid token" });
          cleanup(ws);
          try {
            ws.close(CONNECT_WS_CLOSE_UNAUTHORIZED, "invalid token");
          } catch {}
          return;
        }
        const acceptCheck = deps.canAcceptController?.(trusted.id);
        if (acceptCheck && !acceptCheck.ok) {
          const reason = acceptCheck.error || "device busy";
          send(ws, { type: "authError", error: reason });
          cleanup(ws);
          try {
            ws.close(CONNECT_WS_CLOSE_BUSY, reason);
          } catch {}
          return;
        }
        const timer = pendingTimers.get(ws);
        if (timer) {
          clearTimeout(timer);
          pendingTimers.delete(ws);
        }
        authenticated.set(ws, {
          ws,
          deviceId: trusted.id,
          name: authResult.data.clientName || trusted.name,
          type: authResult.data.clientType || trusted.type,
          ...(remoteHost ? { host: remoteHost } : {}),
          ...(authResult.data.clientPort ? { port: authResult.data.clientPort } : {}),
          connectedAt: Date.now(),
        });
        deps.onClientsChanged?.();
        send(ws, {
          type: "authOk",
          device: deps.getSelfInfo(),
          serverTimeMs: Date.now(),
        });
        send(ws, {
          type: "stateSync",
          snapshot: deps.buildStateSnapshot(),
        });
        connectLog.info(`Connect 控制端已连接: ${trusted.name} (${trusted.id})`);
        return;
      }

      const pingResult = pingFrameSchema.safeParse(parsed);
      if (pingResult.success) {
        send(ws, {
          type: "pong",
          clientTimeMs: pingResult.data.clientTimeMs,
          serverTimeMs: Date.now(),
        });
        return;
      }

      const cmdResult = commandFrameSchema.safeParse(parsed);
      if (cmdResult.success) {
        await dispatchCommand(ws, cmdResult.data);
        return;
      }

      const maybeCmdId =
        parsed && typeof parsed === "object" && "cmdId" in parsed
          ? String((parsed as { cmdId?: unknown }).cmdId ?? "")
          : "";
      if (maybeCmdId) {
        send(ws, { type: "ack", cmdId: maybeCmdId, ok: false, error: "invalid command" });
      }
    },
    onClose(_evt: CloseEvent, ws: WSContext) {
      const existed = authenticated.has(ws);
      cleanup(ws);
      if (existed) connectLog.info("Connect 控制端已断开");
    },
    onError(_evt: Event, ws: WSContext) {
      cleanup(ws);
    },
  });

  return {
    createHandlers,
    broadcast,
    kickDevice,
    releaseDevice,
    closeAll,
    getOnlineClientIds,
    getConnectedControllers,
    getClientCount,
  };
};

export type ConnectWsHub = ReturnType<typeof createConnectWsHub>;
