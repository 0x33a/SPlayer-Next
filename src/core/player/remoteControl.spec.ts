import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import type { PlaybackContext, Track } from "@shared/types/player";

const mocks = vi.hoisted(() => ({
  remote: false,
  sendCommand: vi.fn().mockResolvedValue({ ok: true }),
  playerLoad: vi.fn().mockResolvedValue({
    success: true,
    data: {
      generation: 1,
      detail: {
        quality: {
          sampleRate: 44100,
          channels: 2,
          bitsPerSample: 16,
          bitRate: 320000,
          codec: "mp3",
        },
      },
      mediaInfo: { title: "Song", artists: [], album: null, duration: 180000 },
      playback: { position: 0, state: "playing", speed: 1, timestamp: 0 },
    },
  }),
  playerStop: vi.fn().mockResolvedValue({ success: true }),
  historyRecord: vi.fn(),
  resolveSource: vi.fn().mockResolvedValue({ source: "https://cdn/a.mp3", provider: "official" }),
  fmStart: vi.fn(),
  fmNext: vi.fn(),
  fmDislike: vi.fn(),
  queueSet: vi.fn(),
  queueEntries: { value: [] as Array<{ track: Track; context?: PlaybackContext }> },
  queueLength: { value: 0 },
  currentTrack: null as Track | null,
  currentContext: undefined as PlaybackContext | undefined,
  respondReplaceQueue: vi.fn(),
  respondAction: vi.fn(),
  notifyQueueChanged: vi.fn(),
  syncPlayMode: vi.fn(),
  syncSpecialMode: vi.fn(),
  user: {
    isLoggedIn: true,
    likedPlaylistId: "liked-1",
    likedSongIds: new Set(["seed-1"]),
  },
}));

vi.mock("@/services/connect/remoteSession", () => ({
  isRemotePlaybackActive: () => mocks.remote,
}));
vi.mock("@/stores/history", () => ({
  useHistoryStore: () => ({ record: mocks.historyRecord }),
}));
vi.mock("@/stores/user", () => ({
  useUserStore: () => mocks.user,
}));
vi.mock("@/services/audioSource", () => ({
  resolveTrackSource: mocks.resolveSource,
}));
vi.mock("@/stores/media", () => ({
  useMediaStore: () => ({
    track: mocks.currentTrack,
    playbackContext: mocks.currentContext,
    setTrack(track: Track | null) {
      mocks.currentTrack = track;
    },
    setPlaybackContext(context: PlaybackContext | undefined) {
      mocks.currentContext = context;
    },
    enrichTrack: vi.fn(),
    setLyric: vi.fn(),
    updateLyricIndex: vi.fn(),
    clear: vi.fn(),
  }),
}));
vi.mock("@/services/playback", () => ({
  getCurrentTime: () => 0,
  setCurrentTime: vi.fn((ms: number) => ms),
  setDuration: vi.fn(),
  setPlaying: vi.fn(),
  setSpeed: vi.fn(),
  setSeeking: vi.fn(),
  reset: vi.fn(),
  setFftFrame: vi.fn(),
}));
vi.mock("@/apis/recommend/netease", () => ({
  fetchHeartModeList: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/services/lyric/loader", () => ({
  beginLoad: vi.fn(),
  loadForTrack: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/services/coverLoader", () => ({
  loadCoverForTrack: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/utils/color", () => ({ extractColorFromUrl: vi.fn() }));
vi.mock("@/services/nextTrackPreloader", () => ({
  consumePreloadedTrack: () => null,
  disposeNextTrackPreload: vi.fn(),
  invalidateNextTrackPreload: vi.fn(),
  installNextTrackPreloadWatchers: vi.fn(),
  beginPreparedTransition: vi.fn(),
  peekPreparedTrack: () => null,
  finishPreparedTransition: vi.fn(),
  scheduleNextTrackPreload: vi.fn(),
}));
vi.mock("@/services/cacheScheduler", () => ({ schedule: vi.fn(), tick: vi.fn(), cancel: vi.fn() }));
vi.mock("@/services/abLoop", () => ({ reset: vi.fn(), checkLoop: vi.fn() }));
vi.mock("@/services/autoClose", () => ({ onTrackEnded: () => false }));
vi.mock("./fm", () => ({
  start: mocks.fmStart,
  next: mocks.fmNext,
  dislikeCurrent: mocks.fmDislike,
}));
vi.mock("@/stores/queue", () => ({
  queue: { value: [] },
  queueEntries: mocks.queueEntries,
  queueLength: mocks.queueLength,
  setQueue: (tracks: Track[], context?: PlaybackContext) => {
    mocks.queueSet(tracks, context);
    mocks.queueEntries.value = tracks.map((track) => ({ track, context }));
    mocks.queueLength.value = tracks.length;
    mocks.currentTrack = tracks[0] ?? null;
    mocks.currentContext = context;
  },
  shuffleQueue: vi.fn(),
  unshuffleQueue: vi.fn(() => 0),
  insertToQueue: vi.fn(() => 0),
  insertManyToQueue: vi.fn(),
  removeFromQueue: vi.fn(),
  moveInQueue: vi.fn(),
  findTrackIndex: vi.fn(() => -1),
  updateQueueTracks: vi.fn(),
  updateQueueItem: vi.fn(),
  restoreQueue: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/stores/settings", () => ({
  useSettingsStore: () => ({
    preset: { skipKeywordsSongs: false, skipTrackKeywords: [] },
    player: { loudnessNormalization: false },
  }),
}));
vi.mock("@/stores/status", () => {
  const status = {
    playIndex: 0,
    state: "stopped",
    isPlaying: false,
    trackLoading: false,
    transitioning: false,
    transitionMode: "none",
    currentSource: null as string | null,
    position: 0,
    duration: 0,
    volume: 1,
    speed: 1,
    repeatMode: "list",
    shuffleMode: "off",
    heartMode: false,
    fmMode: false,
    fmOptions: { mode: "DEFAULT" },
    lyricOffsetMs: 0,
    get currentTrack() {
      return mocks.queueEntries.value[status.playIndex]?.track ?? null;
    },
    get currentPlaybackContext() {
      return mocks.queueEntries.value[status.playIndex]?.context;
    },
    get currentIndex() {
      return status.playIndex;
    },
  };
  return {
    useStatusStore: () => {
      (mocks as { status?: typeof status }).status = status;
      return status;
    },
  };
});
vi.mock("@/composables/useToast", () => ({
  toast: { info: vi.fn(), warning: vi.fn(), error: vi.fn(), success: vi.fn() },
}));
vi.mock("@/i18n", () => ({ default: { global: { t: (k: string) => k, te: () => false } } }));

const makeTrack = (id: string): Track => ({
  id,
  source: "netease",
  title: `Track ${id}`,
  artists: [{ name: "Artist" }],
  duration: 180_000,
});

describe("Connect 远端模式播放控制与队列替换", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    mocks.remote = false;
    mocks.queueEntries.value = [];
    mocks.queueLength.value = 0;
    mocks.currentTrack = null;
    mocks.currentContext = undefined;
    mocks.resolveSource.mockResolvedValue({ source: "https://cdn/a.mp3", provider: "official" });
    const status = (
      mocks as {
        status?: {
          heartMode: boolean;
          fmMode: boolean;
          playIndex: number;
          currentSource: string | null;
        };
      }
    ).status;
    if (status) {
      status.heartMode = false;
      status.fmMode = false;
      status.playIndex = 0;
      status.currentSource = null;
    }
    Object.assign(window, {
      api: {
        player: {
          load: mocks.playerLoad,
          stop: mocks.playerStop,
          play: vi.fn().mockResolvedValue({ success: true }),
          pause: vi.fn().mockResolvedValue({ success: true }),
          seek: vi.fn().mockResolvedValue({ success: true }),
          syncPlayMode: mocks.syncPlayMode,
          syncSpecialMode: mocks.syncSpecialMode,
          respondReplaceQueue: mocks.respondReplaceQueue,
          respondAction: mocks.respondAction,
        },
        connect: {
          sendCommand: mocks.sendCommand,
          notifyQueueChanged: mocks.notifyQueueChanged,
          reportTrackUnavailable: vi.fn(),
        },
      },
    });
  });

  it("控制端在远端模式下触发心动模式、私人 FM、playFrom 与 playNow 均转发远端且不触发本地加载或历史记录", async () => {
    mocks.remote = true;
    const player = await import("./index");
    const tracks = [makeTrack("1"), makeTrack("2")];
    const ctx: PlaybackContext = { provider: "netease", originId: "p1", originType: "playlist" };

    expect(await player.playHeartMode(tracks, { context: ctx })).toBe(true);
    expect(mocks.sendCommand).toHaveBeenCalledWith({
      action: "playHeartMode",
      tracks: [expect.objectContaining({ id: "1" }), expect.objectContaining({ id: "2" })],
      context: ctx,
    });

    player.exitHeartMode();
    expect(mocks.sendCommand).toHaveBeenCalledWith({ action: "exitHeartMode" });

    expect(await player.playPersonalFm({ mode: "EXPLORE" })).toBe(true);
    expect(mocks.sendCommand).toHaveBeenCalledWith({
      action: "playPersonalFm",
      options: { mode: "EXPLORE" },
    });

    await player.dislikeFmTrack();
    expect(mocks.sendCommand).toHaveBeenCalledWith({ action: "dislikeFm" });

    await player.playFrom(tracks, { startIndex: 1, context: ctx });
    expect(mocks.sendCommand).toHaveBeenCalledWith({
      action: "replaceQueue",
      tracks: [expect.objectContaining({ id: "1" }), expect.objectContaining({ id: "2" })],
      startIndex: 1,
      autoPlay: true,
      context: ctx,
    });

    await player.playNow(tracks[0], ctx);
    expect(mocks.sendCommand).toHaveBeenCalledWith({
      action: "playTrack",
      track: expect.objectContaining({ id: "1" }),
      context: ctx,
    });

    expect(mocks.playerLoad).not.toHaveBeenCalled();
    expect(mocks.historyRecord).not.toHaveBeenCalled();
  });

  it("被控端收到 replaceQueue、playHeartMode、playPersonalFm 事件时真正加载新曲目并回执", async () => {
    mocks.remote = false;
    const { handleEvent } = await import("./events");
    const tracks = [makeTrack("10"), makeTrack("11")];

    await handleEvent({
      type: "replaceQueue",
      data: { tracks, startIndex: 0, autoPlay: true, requestId: "req-1" },
    });
    expect(mocks.playerLoad).toHaveBeenCalledTimes(1);
    expect(mocks.respondReplaceQueue).toHaveBeenCalledWith("req-1", { ok: true });

    mocks.playerLoad.mockClear();
    await handleEvent({
      type: "playHeartMode",
      data: { tracks, requestId: "req-2" },
    });
    expect(mocks.playerLoad).toHaveBeenCalledTimes(1);
    expect(mocks.respondAction).toHaveBeenCalledWith("req-2", { ok: true });

    mocks.playerLoad.mockClear();
    mocks.fmStart.mockResolvedValueOnce(makeTrack("fm-1"));
    await handleEvent({
      type: "playPersonalFm",
      data: { options: { mode: "DEFAULT" }, requestId: "req-3" },
    });
    expect(mocks.playerLoad).toHaveBeenCalledTimes(1);
    expect(mocks.respondAction).toHaveBeenCalledWith("req-3", { ok: true });
  });
});
