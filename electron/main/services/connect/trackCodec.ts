import type { ConnectTrack } from "@shared/types/connect";
import type { Track } from "@shared/types/player";

/**
 * 规范化流媒体服务器地址，用于跨机同源匹配
 * @param url - 原始服务器 URL
 * @returns 规范化后的地址；无效时返回空字符串
 */
export const normalizeServerUrl = (url: string | undefined): string => {
  if (!url) return "";
  const trimmed = url.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}`;
  } catch {
    return trimmed.toLowerCase();
  }
};

/**
 * 过滤可能过大的封面数据（如本地内嵌 base64 Data URL），避免队列传输膨胀
 * @param cover - 原始封面地址
 * @returns 可安全传输的封面地址
 */
const sanitizeCover = (cover: string | undefined): string | undefined => {
  if (!cover) return undefined;
  if (cover.startsWith("data:") && cover.length > 4096) return undefined;
  if (cover.startsWith("cache://") || cover.startsWith("file://")) return undefined;
  return cover;
};

/**
 * 裁剪冗余字段并脱敏，构造跨机传输的轻量曲目
 * @param track - 原始曲目
 * @param resolveServerUrl - 根据流媒体 serverId 查找服务器地址的回调
 * @returns 轻量 Connect 曲目
 */
export const stripTrackForConnect = (
  track: Track,
  resolveServerUrl?: (serverId: string) => string | undefined,
): ConnectTrack => {
  const sanitized: ConnectTrack = {
    id: track.id,
    source: track.source,
    title: track.title,
    artists: (track.artists ?? []).map((artist) => ({
      ...(artist.id ? { id: artist.id } : {}),
      name: artist.name,
    })),
    duration: Number.isFinite(track.duration) && track.duration >= 0 ? track.duration : 0,
  };
  if (track.extId) sanitized.extId = track.extId;
  if (track.mediaId) sanitized.mediaId = track.mediaId;
  if (track.album) {
    const cover = sanitizeCover(track.album.cover);
    sanitized.album = {
      ...(track.album.id ? { id: track.album.id } : {}),
      name: track.album.name,
      ...(cover ? { cover } : {}),
    };
  }
  const cover = sanitizeCover(track.cover);
  if (cover) sanitized.cover = cover;
  if (track.fee !== undefined) sanitized.fee = track.fee;
  if (track.explicit !== undefined) sanitized.explicit = track.explicit;
  if (track.cloud !== undefined) sanitized.cloud = track.cloud;
  if (track.source === "plugin" && track.plugin) {
    sanitized.plugin = track.plugin;
  }
  if (track.source === "streaming") {
    if (track.originalId) sanitized.originalId = track.originalId;
    const rawUrl = track.serverId ? resolveServerUrl?.(track.serverId) : undefined;
    const normalized = normalizeServerUrl(rawUrl);
    if (normalized) sanitized.serverUrl = normalized;
  }
  return sanitized;
};

/** 流媒体服务器匹配结果 */
export interface RemappedTrackResult {
  /** 映射后的曲目 */
  track: ConnectTrack;
  /** 若为流媒体但本机无匹配服务器，返回原因 */
  unmatchedReason?: "streaming_unmatched";
}

/**
 * 在播放端将收到的曲目映射为本机可识别身份
 * 流媒体仅按规范化服务器地址匹配同源实例，不跨机传递凭据
 * @param track - 控制端发来的曲目
 * @param servers - 本机已配置的流媒体服务器列表
 * @returns 映射后的曲目及不可用原因
 */
export const remapIncomingTrack = (
  track: ConnectTrack,
  servers: ReadonlyArray<{ id: string; url: string; mediaRevision?: number }>,
): RemappedTrackResult => {
  const cleaned = stripTrackForConnect(track);
  if (track.source !== "streaming") {
    return { track: cleaned };
  }
  const targetUrl = normalizeServerUrl(track.serverUrl);
  if (!targetUrl || !track.originalId) {
    return { track: cleaned, unmatchedReason: "streaming_unmatched" };
  }
  const matched = servers.find((server) => normalizeServerUrl(server.url) === targetUrl);
  if (!matched) {
    return { track: cleaned, unmatchedReason: "streaming_unmatched" };
  }
  return {
    track: {
      ...cleaned,
      serverId: matched.id,
      originalId: track.originalId,
      serverUrl: targetUrl,
      ...(matched.mediaRevision !== undefined ? { serverRevision: matched.mediaRevision } : {}),
    },
  };
};
