import type {
  ConnectStateSnapshot,
  ConnectTrack,
  ConnectTrackUnavailableEvent,
  ConnectWsServerMessage,
} from "@shared/types/connect";
import type {
  PlaybackContext,
  PlayerState,
  RepeatMode,
  ShuffleMode,
  Track,
} from "@shared/types/player";
import type { PersonalFmOptions } from "@shared/types/platform/netease";
import type { LyricData } from "@shared/types/lyrics";
import type { LyricInput, LyricLine } from "lyric-kit";
import * as playback from "@/services/playback";
import { useMediaStore } from "@/stores/media";
import { useStatusStore } from "@/stores/status";

/** 远端会话活跃标志（供 player/stats 等模块无循环依赖读取） */
let remoteActive = false;
/** 当前远端曲目 ID */
let currentRemoteTrackId: string | null = null;
/** 最新远端权威状态锚点 */
let lastSnapshot: ConnectStateSnapshot | null = null;
/** 远端与本机时钟差（serverMs - localMs） */
let clockOffsetMs = 0;
/** RAF 句柄 */
let rafId: number | null = null;
/** 低频同步进度条的上次写入时刻 */
let lastUiSyncAt = 0;
/** 窗口可见性监听是否已绑定 */
let visibilityBound = false;

/** 进入 Remote 模式前的本地状态快照，用于断开后安全退回暂停态 */
interface LocalBackup {
  track: Track | null;
  context: PlaybackContext | undefined;
  activeLyric: LyricData;
  lyricContent: LyricInput | null;
  parsedLyric: LyricLine[];
  playIndex: number;
  state: PlayerState;
  position: number;
  duration: number;
  volume: number;
  repeatMode: RepeatMode;
  shuffleMode: ShuffleMode;
  heartMode: boolean;
  fmMode: boolean;
  fmOptions: PersonalFmOptions;
  lyricOffsetMs: number;
}

let localBackup: LocalBackup | null = null;

/**
 * 纯函数：根据远端权威锚点与时钟偏移计算当前插值位置
 * @param snapshot - 远端权威状态快照
 * @param offsetMs - 估算时钟偏移（serverMs - localMs）
 * @param nowMs - 本机当前墙钟时间（毫秒）
 * @returns 插值后的播放位置（毫秒）
 */
export const computeInterpolatedPosition = (
  snapshot: ConnectStateSnapshot,
  offsetMs: number,
  nowMs = Date.now(),
): number => {
  const maxDuration = snapshot.durationMs > 0 ? snapshot.durationMs : Infinity;
  const base = Math.max(0, snapshot.positionMs);
  if (snapshot.state !== "playing") {
    return Math.min(base, maxDuration);
  }
  const localAnchorMs = snapshot.anchorServerMs - offsetMs;
  const elapsedMs = Math.max(0, nowMs - localAnchorMs);
  const speed = Number.isFinite(snapshot.speed) && snapshot.speed > 0 ? snapshot.speed : 1;
  return Math.min(base + elapsedMs * speed, maxDuration);
};

/** 当前是否处于 Remote 控制模式 */
export const isRemotePlaybackActive = (): boolean => remoteActive;

/** 获取当前远端权威状态快照 */
export const getRemoteSnapshot = (): ConnectStateSnapshot | null => lastSnapshot;

/** 停止本地 RAF 插值循环 */
export const stopRemoteInterpolation = (): void => {
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
};

/** 单帧 RAF 更新：窗口隐藏或非播放态立即停止 */
const tickInterpolation = (): void => {
  rafId = null;
  if (!remoteActive || !lastSnapshot || lastSnapshot.state !== "playing") return;
  if (typeof document !== "undefined" && document.hidden) return;

  const now = Date.now();
  const pos = computeInterpolatedPosition(lastSnapshot, clockOffsetMs, now);
  playback.setCurrentTime(pos, { force: true });
  useMediaStore().updateLyricIndex(pos + lastSnapshot.lyricOffsetMs);

  // 低频节流写入响应式 status.position（约 4Hz），避免 60fps 触发组件重渲染
  if (now - lastUiSyncAt >= 250) {
    lastUiSyncAt = now;
    useStatusStore().position = pos;
  }

  rafId = requestAnimationFrame(tickInterpolation);
};

/** 根据可见性与播放态启停 RAF 插值 */
const syncInterpolationLoop = (): void => {
  const shouldRun =
    remoteActive &&
    lastSnapshot?.state === "playing" &&
    (typeof document === "undefined" || !document.hidden);
  if (shouldRun && rafId === null) {
    rafId = requestAnimationFrame(tickInterpolation);
  } else if (!shouldRun) {
    stopRemoteInterpolation();
  }
};

/** 窗口隐藏/恢复时自动停启 RAF 插值 */
const handleVisibilityChange = (): void => {
  syncInterpolationLoop();
};

/** 备份本地显示状态 */
const captureLocalBackup = (): void => {
  if (localBackup) return;
  const media = useMediaStore();
  const status = useStatusStore();
  localBackup = {
    track: media.track,
    context: media.playbackContext,
    activeLyric: media.activeLyric,
    lyricContent: media.lyricContent,
    parsedLyric: media.parsedLyric,
    playIndex: status.playIndex,
    state: status.state === "playing" ? "paused" : status.state,
    position: status.position,
    duration: status.duration,
    volume: status.volume,
    repeatMode: status.repeatMode,
    shuffleMode: status.shuffleMode,
    heartMode: status.heartMode,
    fmMode: status.fmMode,
    fmOptions: { ...toRaw(status.fmOptions) },
    lyricOffsetMs: status.lyricOffsetMs,
  };
};

/** 退出 Remote 模式时恢复本地状态（默认始终退回暂停态，避免意外本机外放） */
const restoreLocalBackup = (restorePlaying = false): void => {
  if (!localBackup) return;
  const backup = localBackup;
  localBackup = null;
  const media = useMediaStore();
  const status = useStatusStore();
  media.track = backup.track;
  media.playbackContext = backup.context;
  media.activeLyric = backup.activeLyric;
  media.lyricContent = backup.lyricContent;
  media.parsedLyric = backup.parsedLyric;
  status.playIndex = backup.playIndex;
  // 控制端连接成功后已停止本机引擎，断开后恢复为 stopped 以便再按播放时重新加载续播
  const nextState = restorePlaying && backup.track ? "playing" : backup.track ? "stopped" : "idle";
  status.state = nextState;
  status.position = backup.position;
  status.duration = backup.duration;
  status.volume = backup.volume;
  status.repeatMode = backup.repeatMode;
  status.shuffleMode = backup.shuffleMode;
  status.heartMode = backup.heartMode;
  status.fmMode = backup.fmMode;
  status.fmOptions = backup.fmOptions;
  status.lyricOffsetMs = backup.lyricOffsetMs;
  playback.setDuration(backup.duration);
  playback.setPlaying(nextState === "playing");
  playback.setCurrentTime(backup.position, { force: true });
};

/** 将远端曲目转换为 UI 可渲染的 Track 对象 */
const toDisplayTrack = (track: ConnectTrack | null): Track | null => {
  if (!track) return null;
  return { ...track };
};

/** 进入 Remote 控制模式 */
export const enterRemoteSession = (): void => {
  if (!remoteActive) {
    captureLocalBackup();
    remoteActive = true;
    currentRemoteTrackId = null;
  }
  if (!visibilityBound && typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibilityChange);
    visibilityBound = true;
  }
};

/** 退出 Remote 控制模式；正常断开时安全退回暂停态，接力失败时允许保留原播放态 */
export const exitRemoteSession = (options?: { restorePlaying?: boolean }): void => {
  stopRemoteInterpolation();
  if (visibilityBound && typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", handleVisibilityChange);
    visibilityBound = false;
  }
  remoteActive = false;
  lastSnapshot = null;
  currentRemoteTrackId = null;
  restoreLocalBackup(options?.restorePlaying ?? false);
};

/** 更新估算时钟偏移 */
export const updateRemoteClockOffset = (offsetMs: number): void => {
  if (Number.isFinite(offsetMs)) {
    clockOffsetMs = offsetMs;
  }
};

/**
 * 将远端权威状态锚点投影到 Pinia 状态与 playback 时间源
 * @param snapshot - 远端权威状态快照
 * @param callbacks - 曲目或队列变更后的拉取回调
 */
export const applyRemoteStateSnapshot = (
  snapshot: ConnectStateSnapshot,
  callbacks?: {
    onTrackChanged?: (trackId: string | null) => void;
    onQueueVersionChanged?: (queueVersion: number) => void;
  },
): void => {
  if (!remoteActive) return;
  const prevQueueVersion = lastSnapshot?.queueVersion;
  lastSnapshot = snapshot;

  const status = useStatusStore();
  const media = useMediaStore();
  const pos = computeInterpolatedPosition(snapshot, clockOffsetMs);

  status.state = snapshot.state;
  status.position = pos;
  status.duration = snapshot.durationMs;
  status.volume = snapshot.volume;
  status.speed = snapshot.speed;
  status.repeatMode = snapshot.repeat;
  status.shuffleMode = snapshot.shuffle;
  if (snapshot.heartMode !== undefined) status.heartMode = snapshot.heartMode;
  if (snapshot.fmMode !== undefined) status.fmMode = snapshot.fmMode;
  if (snapshot.fmOptions !== undefined) status.fmOptions = { ...snapshot.fmOptions };
  status.playIndex = snapshot.currentIndex;
  status.lyricOffsetMs = snapshot.lyricOffsetMs;
  status.trackLoading = snapshot.state === "loading";
  status.transitioning = false;

  playback.setDuration(snapshot.durationMs);
  playback.setSpeed(snapshot.speed);
  playback.setPlaying(snapshot.state === "playing");
  playback.setCurrentTime(pos, { force: true });

  const nextTrack = toDisplayTrack(snapshot.track);
  if (nextTrack) {
    nextTrack.favorite = snapshot.liked;
  }
  const nextTrackId = nextTrack?.id ?? null;
  const trackChanged = nextTrackId !== currentRemoteTrackId;
  media.track = nextTrack;
  if (trackChanged) {
    currentRemoteTrackId = nextTrackId;
    media.parsedLyric = [];
    media.activeLyric = null;
    media.lyricIndex = -1;
    callbacks?.onTrackChanged?.(nextTrackId);
  }
  if (prevQueueVersion !== snapshot.queueVersion) {
    callbacks?.onQueueVersionChanged?.(snapshot.queueVersion);
  }

  syncInterpolationLoop();
};

/** 将远端歌词快照写入渲染层 media store */
export const applyRemoteLyrics = (payload: {
  trackId: string | null;
  lyric: LyricLine[];
  source: LyricData;
  lyricOffsetMs: number;
}): void => {
  if (!remoteActive) return;
  if (payload.trackId !== currentRemoteTrackId) return;
  const media = useMediaStore();
  const status = useStatusStore();
  media.parsedLyric = payload.lyric;
  media.activeLyric = payload.source;
  status.lyricOffsetMs = payload.lyricOffsetMs;
  if (lastSnapshot) {
    const pos = computeInterpolatedPosition(lastSnapshot, clockOffsetMs);
    media.updateLyricIndex(pos + payload.lyricOffsetMs);
  }
};

/** 解释 Connect 远端推送事件类型 */
export type RemoteEventHandlers = {
  onStateSync: (snapshot: ConnectStateSnapshot) => void;
  onQueueChanged: (queueVersion: number, total: number, currentIndex: number) => void;
  onLyricChanged: (trackId: string | null, available: boolean, lyricOffsetMs: number) => void;
  onTrackUnavailable: (event: ConnectTrackUnavailableEvent) => void;
};

/** 分发 WS 远端事件到对应回调 */
export const dispatchRemoteEvent = (
  event: ConnectWsServerMessage,
  handlers: RemoteEventHandlers,
): void => {
  switch (event.type) {
    case "stateSync":
      handlers.onStateSync(event.snapshot);
      break;
    case "queueChanged":
      handlers.onQueueChanged(event.queueVersion, event.total, event.currentIndex);
      break;
    case "lyricChanged":
      handlers.onLyricChanged(event.trackId, event.available, event.lyricOffsetMs);
      break;
    case "trackUnavailable":
      handlers.onTrackUnavailable(event);
      break;
  }
};
