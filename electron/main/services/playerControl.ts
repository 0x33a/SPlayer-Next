/**
 * 播放控制聚合入口
 *
 * 把"外部来源"（系统媒体、HTTP/WS 外部 API、插件）发起的播放控制
 * 播放、暂停和定位交由主窗口执行，状态和音量直接读写引擎
 */

import { randomUUID } from "node:crypto";
import { getMainWindow } from "@main/window";
import { queueQuerySchema } from "@main/services/music";
import { getPlayer } from "@main/services/engine";
import { sendToMain } from "@main/utils/broadcast";
import { toMs } from "@main/utils/time";
import type {
  PlaybackContext,
  ShuffleMode,
  RepeatMode,
  Track,
  PlayerState,
  PlayerEvent,
  PlayerSpecialMode,
} from "@shared/types/player";
import type { PersonalFmOptions } from "@shared/types/platform/netease";
import type {
  PlaybackStatusSnapshot,
  PlaybackQueueOptions,
  PlaybackQueueSnapshot,
} from "@shared/types/music";
import { getTrayPlayMode } from "@main/services/tray";
import * as nowPlaying from "@main/services/nowPlaying";

let currentIndex = -1;
let specialMode: PlayerSpecialMode = { heartMode: false, fmMode: false };
const stateListeners = new Set<() => void>();

/** 通知低频控制状态变更（例如音量、播放模式） */
export const notifyControlStateChanged = (): void => {
  for (const listener of stateListeners) listener();
};

/**
 * 订阅控制层状态变更（音量、播放模式等）
 * @param listener - 回调
 * @returns 取消订阅函数
 */
export const onControlStateChanged = (listener: () => void): (() => void) => {
  stateListeners.add(listener);
  return () => stateListeners.delete(listener);
};

/**
 * 等待主窗口完成队列查询或定位，超时后释放本次监听器
 * @param event - 含有唯一请求标识的播放操作
 * @param channel - 本次操作的响应通道
 * @param timeout - 最长等待时间（毫秒）
 * @returns 渲染层操作结果
 */
const requestPlayback = <T>(event: PlayerEvent, channel: string, timeout: number): Promise<T> => {
  const window = getMainWindow();
  if (!window || window.isDestroyed() || window.webContents.isDestroyed()) {
    return Promise.reject(new Error("Playback window is unavailable"));
  }
  const ipc = window.webContents.ipc;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ipc.removeListener(channel, receive);
      reject(new Error("Playback request timed out"));
    }, timeout);
    /**
     * 释放计时器并返回本次请求的结果
     * @param _event - 主窗口的 IPC 事件
     * @param result - 播放操作结果
     */
    const receive = (_event: Electron.IpcMainEvent, result: T): void => {
      clearTimeout(timer);
      resolve(result);
    };
    ipc.once(channel, receive);
    window.webContents.send("player:event", event);
  });
};

/**
 * 读取主窗口的队列分页
 * @param options - 队列偏移与返回条数
 * @returns 当前队列快照
 */
const getQueue = async (options: PlaybackQueueOptions = {}): Promise<PlaybackQueueSnapshot> => {
  const query = queueQuerySchema.parse(options);
  const requestId = randomUUID();
  return requestPlayback(
    { type: "getQueue", data: { requestId, ...query } },
    `player:queue-response:${requestId}`,
    5000,
  );
};

/**
 * 外部定位与进度条共用换源流程，完成后回传实际结果
 * @param positionMs - 目标位置（毫秒）
 */
const seek = async (positionMs: number): Promise<void> => {
  const requestId = randomUUID();
  const success = await requestPlayback<boolean>(
    { type: "seekTo", data: { position: positionMs, requestId } },
    `player:seek-response:${requestId}`,
    60000,
  );
  if (!success) throw new Error("Playback seek failed");
  nowPlaying.onSeekAnchor(positionMs);
};

/**
 * 替换当前播放队列并可选从指定索引与位置开始播放
 * @param payload - 队列曲目及起始播放参数
 * @returns 渲染层确认结果
 */
const replaceQueue = async (payload: {
  tracks: Track[];
  startIndex?: number;
  positionMs?: number;
  autoPlay?: boolean;
  context?: PlaybackContext;
}): Promise<{ ok: boolean; error?: string }> => {
  const requestId = randomUUID();
  return requestPlayback<{ ok: boolean; error?: string }>(
    { type: "replaceQueue", data: { ...payload, requestId } },
    `player:replace-queue-response:${requestId}`,
    15000,
  );
};

/**
 * 向主窗口派发需要异步回执的播放控制事件
 * @param event - 播放事件
 * @param requestId - 本次请求标识
 * @param timeout - 最长等待时间（毫秒）
 * @returns 渲染层确认结果
 */
const requestAction = (
  event: PlayerEvent,
  requestId: string,
  timeout = 15000,
): Promise<{ ok: boolean; error?: string }> =>
  requestPlayback<{ ok: boolean; error?: string }>(
    event,
    `player:action-response:${requestId}`,
    timeout,
  );

/**
 * 开启心动模式并等待渲染层确认
 * @param payload - 可选的已拉取曲目、种子 ID、起始索引、进度与播放来源
 * @returns 渲染层执行结果
 */
const playHeartMode = (payload: {
  tracks?: Track[];
  seedId?: string;
  startIndex?: number;
  positionMs?: number;
  context?: PlaybackContext;
}): Promise<{ ok: boolean; error?: string }> => {
  const requestId = randomUUID();
  return requestAction({ type: "playHeartMode", data: { ...payload, requestId } }, requestId);
};

/**
 * 启动或切换私人 FM 模式并等待渲染层确认
 * @param options - 可选的 FM 模式与场景选项
 * @returns 渲染层执行结果
 */
const playPersonalFm = (options?: PersonalFmOptions): Promise<{ ok: boolean; error?: string }> => {
  const requestId = randomUUID();
  return requestAction({ type: "playPersonalFm", data: { options, requestId } }, requestId);
};

/**
 * 标记当前私人 FM 曲目为不喜欢并切到下一首
 * @returns 渲染层执行结果
 */
const dislikeFm = (): Promise<{ ok: boolean; error?: string }> => {
  const requestId = randomUUID();
  return requestAction({ type: "dislikeFm", data: { requestId } }, requestId);
};

export const playerControl = {
  getQueue,
  /**
   * 保存主窗口同步的队列索引，供各外部入口共用
   * @param index - 当前队列索引，无当前队列项时为 -1
   */
  syncQueueIndex: (index: number): void => {
    currentIndex = index;
  },
  /**
   * 保存主窗口同步的特殊播放模式，变化时通知外部监听方
   * @param mode - 心动模式与私人 FM 状态
   */
  syncSpecialMode: (mode: PlayerSpecialMode): void => {
    const prev = specialMode;
    const prevOpt = prev.fmOptions;
    const nextOpt = mode.fmOptions;
    const changed =
      prev.heartMode !== mode.heartMode ||
      prev.fmMode !== mode.fmMode ||
      prevOpt?.mode !== nextOpt?.mode ||
      prevOpt?.submode !== nextOpt?.submode ||
      prevOpt?.limit !== nextOpt?.limit;
    specialMode = {
      heartMode: Boolean(mode.heartMode),
      fmMode: Boolean(mode.fmMode),
      ...(nextOpt ? { fmOptions: { ...nextOpt } } : {}),
    };
    if (changed) notifyControlStateChanged();
  },
  /**
   * 读取当前特殊播放模式快照
   * @returns 心动模式、私人 FM 状态与选项副本
   */
  getSpecialMode: (): PlayerSpecialMode => ({
    heartMode: specialMode.heartMode,
    fmMode: specialMode.fmMode,
    ...(specialMode.fmOptions ? { fmOptions: { ...specialMode.fmOptions } } : {}),
  }),
  /**
   * 读取播放状态并统一时间单位为毫秒
   * @returns 播放状态、当前队列索引、音量与播放模式
   */
  getStatus: (): PlaybackStatusSnapshot => {
    const status = getPlayer().getStatus();
    return {
      state: status.state as PlayerState,
      positionMs: toMs(status.position),
      durationMs: toMs(status.duration),
      volume: status.volume,
      isFinished: status.isFinished,
      currentIndex,
      ...getTrayPlayMode(),
    };
  },
  /** 保持外部播放请求与界面播放请求使用相同的恢复流程 */
  play: (): void => sendToMain("player:event", { type: "play" }),
  /** 在恢复期间记录外部暂停意图 */
  pause: (): void => sendToMain("player:event", { type: "pause" }),
  /** 作废恢复中或正在加载的播放操作 */
  stop: (): void => sendToMain("player:event", { type: "stop" }),
  next: (): void => sendToMain("player:event", { type: "next" }),
  prev: (): void => sendToMain("player:event", { type: "prev" }),
  toggleLike: (): void => sendToMain("player:event", { type: "toggleLike" }),
  setShuffle: (mode: ShuffleMode): void =>
    sendToMain("player:event", { type: "setShuffle", data: { mode } }),
  setRepeat: (mode: RepeatMode): void =>
    sendToMain("player:event", { type: "setRepeat", data: { mode } }),
  playTrack: (track: Track, context?: PlaybackContext): void =>
    sendToMain("player:event", {
      type: "playTrack",
      data: context ? { track, context } : { track },
    }),
  addToQueue: (tracks: Track[], position: "next" | "end", context?: PlaybackContext): void =>
    sendToMain("player:event", {
      type: "addToQueue",
      data: context ? { tracks, position, context } : { tracks, position },
    }),
  /**
   * 替换队列并等待渲染层确认，用于跨机接力
   * @param payload - 新队列与起始播放信息
   */
  replaceQueue,
  /** 开启心动模式并等待渲染层确认 */
  playHeartMode,
  /** 退出心动模式 */
  exitHeartMode: (): void => sendToMain("player:event", { type: "exitHeartMode" }),
  /** 启动或切换私人 FM 模式并等待渲染层确认 */
  playPersonalFm,
  /** 标记当前私人 FM 曲目为不喜欢并切到下一首 */
  dislikeFm,
  /**
   * 播放队列中指定索引的曲目
   * @param index - 队列索引
   */
  playAtIndex: (index: number): void =>
    sendToMain("player:event", { type: "playAtIndex", data: { index } }),
  /**
   * 从队列移除指定索引的曲目
   * @param index - 队列索引
   */
  removeFromQueue: (index: number): void =>
    sendToMain("player:event", { type: "removeFromQueue", data: { index } }),
  /**
   * 调整队列中曲目顺序
   * @param fromIndex - 原索引
   * @param toIndex - 目标索引
   */
  moveQueueItem: (fromIndex: number, toIndex: number): void =>
    sendToMain("player:event", { type: "moveQueueItem", data: { fromIndex, toIndex } }),
  /** 清空当前播放队列 */
  clearQueue: (): void => sendToMain("player:event", { type: "clearQueue" }),
  seek,
  setVolume: (volume: number): void => {
    getPlayer().setVolume(volume);
    notifyControlStateChanged();
  },
  /** 当前播放进度（毫秒） */
  getPosition: (): number => toMs(getPlayer().getPosition()),
};
