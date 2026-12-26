import { describe, expect, it, vi } from "vitest";
import type { ConnectStateSnapshot } from "@shared/types/connect";
import { computeInterpolatedPosition, dispatchRemoteEvent } from "./remoteSession";

const baseSnapshot: ConnectStateSnapshot = {
  stateSeq: 1,
  queueVersion: 1,
  state: "playing",
  positionMs: 10_000,
  durationMs: 60_000,
  anchorServerMs: 100_000,
  speed: 1,
  volume: 0.8,
  repeat: "list",
  shuffle: "off",
  currentIndex: 0,
  track: null,
  liked: false,
  lyricAvailable: false,
  lyricOffsetMs: 0,
};

describe("Connect 远端状态插值与事件分发", () => {
  it("按时钟偏移与倍速平滑插值并在曲长处钳制", () => {
    // server 比 local 快 500ms => localAnchor = 100_000 - 500 = 99_500
    expect(computeInterpolatedPosition(baseSnapshot, 500, 101_500)).toBe(12_000);
    expect(computeInterpolatedPosition({ ...baseSnapshot, speed: 2 }, 500, 101_500)).toBe(14_000);
    expect(computeInterpolatedPosition(baseSnapshot, 0, 200_000)).toBe(60_000);
  });

  it("暂停态冻结在锚点位置不继续增长", () => {
    expect(computeInterpolatedPosition({ ...baseSnapshot, state: "paused" }, 0, 150_000)).toBe(
      10_000,
    );
  });

  it("准确分发 stateSync、queueChanged、lyricChanged、trackUnavailable", () => {
    const handlers = {
      onStateSync: vi.fn(),
      onQueueChanged: vi.fn(),
      onLyricChanged: vi.fn(),
      onTrackUnavailable: vi.fn(),
    };
    dispatchRemoteEvent({ type: "stateSync", snapshot: baseSnapshot }, handlers);
    dispatchRemoteEvent(
      { type: "queueChanged", queueVersion: 2, total: 5, currentIndex: 1 },
      handlers,
    );
    dispatchRemoteEvent(
      { type: "lyricChanged", trackId: "t1", available: true, lyricOffsetMs: 100 },
      handlers,
    );
    dispatchRemoteEvent(
      { type: "trackUnavailable", trackId: "t2", title: "Local", reason: "local", skipped: true },
      handlers,
    );

    expect(handlers.onStateSync).toHaveBeenCalledWith(baseSnapshot);
    expect(handlers.onQueueChanged).toHaveBeenCalledWith(2, 5, 1);
    expect(handlers.onLyricChanged).toHaveBeenCalledWith("t1", true, 100);
    expect(handlers.onTrackUnavailable).toHaveBeenCalledWith(
      expect.objectContaining({ trackId: "t2", reason: "local", skipped: true }),
    );
  });
});
