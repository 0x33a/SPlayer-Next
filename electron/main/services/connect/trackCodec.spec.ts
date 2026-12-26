import { describe, expect, it } from "vitest";
import type { Track } from "@shared/types/player";
import { normalizeServerUrl, remapIncomingTrack, stripTrackForConnect } from "./trackCodec";

describe("Connect 曲目脱敏与流媒体同源映射", () => {
  it("规范化服务器地址去除尾部斜杠与大小写差异", () => {
    expect(normalizeServerUrl(" HTTP://NAS.LOCAL:4533/subsonic/// ")).toBe(
      "http://nas.local:4533/subsonic",
    );
    expect(normalizeServerUrl("")).toBe("");
  });

  it("裁剪本地私有路径与大体积内嵌封面，并附带流媒体规范化地址", () => {
    const raw: Track = {
      id: "stream-1",
      source: "streaming",
      serverId: "srv-a",
      originalId: "orig-42",
      path: "C:/secret/song.flac",
      title: "Test",
      artists: [{ id: "ar-1", name: "Artist", avatar: "file:///a.png" }],
      album: { id: "al-1", name: "Album", cover: "cache://covers/1.jpg" },
      duration: 210_000,
      cover: `data:image/png;base64,${"A".repeat(5000)}`,
    };
    const stripped = stripTrackForConnect(raw, (id) =>
      id === "srv-a" ? "https://Music.Example.com:443/" : undefined,
    );
    expect(stripped.path).toBeUndefined();
    expect(stripped.cover).toBeUndefined();
    expect(stripped.album?.cover).toBeUndefined();
    expect(stripped.originalId).toBe("orig-42");
    expect(stripped.serverUrl).toBe("https://music.example.com");
  });

  it("播放端按规范化地址映射流媒体服务器，无匹配时返回不可用原因", () => {
    const incoming = {
      id: "stream-1",
      source: "streaming" as const,
      originalId: "orig-42",
      serverUrl: "http://nas.local:4533/",
      title: "Song",
      artists: [{ name: "Artist" }],
      duration: 180_000,
    };

    const matched = remapIncomingTrack(incoming, [
      { id: "srv-local-b", url: "http://NAS.LOCAL:4533", mediaRevision: 3 },
    ]);
    expect(matched.unmatchedReason).toBeUndefined();
    expect(matched.track.serverId).toBe("srv-local-b");
    expect(matched.track.originalId).toBe("orig-42");
    expect(matched.track.serverRevision).toBe(3);

    const unmatched = remapIncomingTrack(incoming, [
      { id: "other", url: "http://other.local:4533" },
    ]);
    expect(unmatched.unmatchedReason).toBe("streaming_unmatched");
  });
});
