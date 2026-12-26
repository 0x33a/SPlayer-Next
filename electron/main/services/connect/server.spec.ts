import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@main/utils/logger", () => ({
  connectLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import type { WSContext } from "hono/ws";
import {
  CONNECT_MAX_QUEUE_LENGTH,
  CONNECT_WS_CLOSE_BUSY,
  CONNECT_WS_CLOSE_UNAUTHORIZED,
  type ConnectStateSnapshot,
  type ConnectWsServerMessage,
} from "@shared/types/connect";
import { createConnectAuthManager } from "./auth";
import { buildConnectRoutes } from "./routes";
import { createConnectWsHub, type ConnectPlayerAdapter } from "./ws";

const tempDirs: string[] = [];

const makeSelf = () => ({
  id: "device-b",
  name: "Desktop B",
  type: "desktop" as const,
  protocolVersion: 1,
  appVersion: "1.2.1",
  port: 14560,
  authRequired: true,
});

const makeState = (seq = 1): ConnectStateSnapshot => ({
  stateSeq: seq,
  queueVersion: 1,
  state: "playing",
  positionMs: 12_000,
  durationMs: 240_000,
  anchorServerMs: 1_700_000_000_000,
  speed: 1,
  volume: 0.7,
  repeat: "list",
  shuffle: "off",
  currentIndex: 0,
  track: {
    id: "t1",
    source: "netease",
    title: "Track 1",
    artists: [{ name: "A" }],
    duration: 240_000,
  },
  liked: false,
  lyricAvailable: true,
  lyricOffsetMs: 0,
});

const makePlayer = (): ConnectPlayerAdapter => ({
  play: vi.fn(),
  pause: vi.fn(),
  stop: vi.fn(),
  next: vi.fn(),
  prev: vi.fn(),
  toggleLike: vi.fn(),
  seek: vi.fn().mockResolvedValue(undefined),
  setVolume: vi.fn(),
  setRepeat: vi.fn(),
  setShuffle: vi.fn(),
  playTrack: vi.fn(),
  replaceQueue: vi.fn().mockResolvedValue({ ok: true }),
  playAtIndex: vi.fn(),
  addToQueue: vi.fn(),
  removeFromQueue: vi.fn(),
  moveQueueItem: vi.fn(),
  clearQueue: vi.fn(),
  playHeartMode: vi.fn().mockResolvedValue({ ok: true }),
  exitHeartMode: vi.fn(),
  playPersonalFm: vi.fn().mockResolvedValue({ ok: true }),
  dislikeFm: vi.fn().mockResolvedValue({ ok: true }),
});

const createMockWs = () => {
  const sent: ConnectWsServerMessage[] = [];
  let closed: { code?: number; reason?: string } | null = null;
  const ws = {
    send: vi.fn((raw: string) => sent.push(JSON.parse(raw) as ConnectWsServerMessage)),
    close: vi.fn((code?: number, reason?: string) => {
      closed = { code, reason };
    }),
  } as unknown as WSContext;
  return { ws, sent, getClosed: () => closed };
};

const setup = (authTimeoutMs = 5000) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "splayer-connect-srv-"));
  tempDirs.push(dir);
  let seq = 0;
  const player = makePlayer();
  const auth = createConnectAuthManager(path.join(dir, "connect.json"), {
    getSelfInfo: makeSelf,
    onDeviceRevoked: (id) => hub.kickDevice(id),
  });
  const hub = createConnectWsHub(
    {
      auth,
      player,
      getSelfInfo: makeSelf,
      buildStateSnapshot: () => makeState(++seq),
      getStreamingServers: () => [{ id: "srv-b", url: "http://nas.local:4533" }],
    },
    authTimeoutMs,
  );
  const routes = buildConnectRoutes({
    auth,
    getSelfInfo: makeSelf,
    buildStateSnapshot: () => makeState(++seq),
    getQueueSnapshot: async (offset, limit) => ({
      queueVersion: 1,
      tracks: [],
      total: 0,
      currentIndex: -1,
      offset: offset + (limit - limit),
    }),
    getLyricSnapshot: () => ({ trackId: "t1", lyric: [], source: null, lyricOffsetMs: 0 }),
    searchOnline: async (options) => ({
      platform: options.platform,
      page: options.page ?? 1,
      total: 0,
      hasMore: false,
      tracks: [],
    }),
    searchLibrary: () => ({ total: 0, tracks: [] }),
  });

  const issueToken = (clientId = "device-a") => {
    const req = auth.createPairRequest({
      clientId,
      clientName: "Desktop A",
      clientType: "desktop",
    });
    auth.respondPairRequest(req.requestId, true);
    const res = auth.confirmPairRequest(req.requestId, clientId);
    if (res.status !== "approved") throw new Error("expected approved");
    return res.token;
  };

  return { auth, hub, routes, player, issueToken };
};

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Connect HTTP 路由与鉴权", () => {
  it("info 公开可访问，业务端点无 Token 返回 401，携带合法 Token 返回 200", async () => {
    const { routes, issueToken } = setup();
    const infoRes = await routes.request("/info");
    expect(infoRes.status).toBe(200);
    expect(await infoRes.json()).toMatchObject({ id: "device-b", authRequired: true });

    for (const url of [
      "/state",
      "/queue?offset=0&limit=100",
      "/lyrics",
      "/search?q=test",
      "/library/search?q=test",
    ]) {
      const denied = await routes.request(url);
      expect(denied.status).toBe(401);
    }

    const token = issueToken();
    const stateRes = await routes.request("/state", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(stateRes.status).toBe(200);
    expect(await stateRes.json()).toMatchObject({ state: "playing", positionMs: 12_000 });
  });
});

describe("Connect WebSocket 会话与命令分发", () => {
  it("首帧鉴权超时自动关闭连接（4001）", async () => {
    vi.useFakeTimers();
    const { hub } = setup(500);
    const handlers = hub.createHandlers();
    const mock = createMockWs();

    handlers.onOpen(new Event("open"), mock.ws);
    vi.advanceTimersByTime(600);

    expect(mock.getClosed()).toEqual({
      code: CONNECT_WS_CLOSE_UNAUTHORIZED,
      reason: "auth timeout",
    });
    expect(mock.sent[0]).toMatchObject({ type: "authError" });
  });

  it("未认证发送命令直接拒绝并关闭", async () => {
    const { hub, player } = setup();
    const handlers = hub.createHandlers();
    const mock = createMockWs();

    handlers.onOpen(new Event("open"), mock.ws);
    await handlers.onMessage(
      { data: JSON.stringify({ type: "cmd", cmdId: "c1", action: "play" }) } as MessageEvent,
      mock.ws,
    );

    expect(player.play).not.toHaveBeenCalled();
    expect(mock.getClosed()?.code).toBe(CONNECT_WS_CLOSE_UNAUTHORIZED);
  });

  it("认证后推送权威状态锚点、响应 ping/pong、支持吊销踢下线", async () => {
    const { auth, hub, issueToken } = setup();
    const token = issueToken("client-1");
    const handlers = hub.createHandlers();
    const mock = createMockWs();

    handlers.onOpen(new Event("open"), mock.ws);
    await handlers.onMessage(
      {
        data: JSON.stringify({
          type: "auth",
          token,
          clientId: "client-1",
          clientName: "Desktop A",
          clientType: "desktop",
        }),
      } as MessageEvent,
      mock.ws,
    );

    expect(mock.sent[0]).toMatchObject({ type: "authOk" });
    expect(mock.sent[1]).toMatchObject({ type: "stateSync", snapshot: { stateSeq: 1 } });

    await handlers.onMessage(
      { data: JSON.stringify({ type: "ping", clientTimeMs: 12345 }) } as MessageEvent,
      mock.ws,
    );
    expect(mock.sent[2]).toMatchObject({ type: "pong", clientTimeMs: 12345 });

    // 吊销后立刻踢下线
    auth.revokeDevice("client-1");
    expect(mock.getClosed()).toEqual({
      code: CONNECT_WS_CLOSE_UNAUTHORIZED,
      reason: "device revoked",
    });
    expect(hub.getClientCount()).toBe(0);
  });

  it("记录在线控制端信息并支持优雅释放（反转连接）", async () => {
    const { hub, issueToken } = setup();
    const token = issueToken("client-rev");
    const handlers = hub.createHandlers("192.168.2.107");
    const mock = createMockWs();

    handlers.onOpen(new Event("open"), mock.ws);
    await handlers.onMessage(
      {
        data: JSON.stringify({
          type: "auth",
          token,
          clientId: "client-rev",
          clientName: "M2Pro",
          clientType: "desktop",
          clientPort: 14560,
        }),
      } as MessageEvent,
      mock.ws,
    );

    expect(hub.getConnectedControllers()).toEqual([
      expect.objectContaining({
        id: "client-rev",
        name: "M2Pro",
        type: "desktop",
        host: "192.168.2.107",
        port: 14560,
      }),
    ]);

    hub.releaseDevice("client-rev", "reverse");
    expect(mock.sent.at(-1)).toEqual({ type: "sessionReleased", reason: "reverse" });
    expect(mock.getClosed()).toEqual({ code: 1000, reason: "session reversed" });
    expect(hub.getConnectedControllers()).toEqual([]);
  });

  it("当前设备正在控制其他设备时拒绝入站连接（4002）且保留信任关系", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "splayer-connect-srv-busy-"));
    tempDirs.push(dir);
    const player = makePlayer();
    const auth = createConnectAuthManager(path.join(dir, "connect.json"), {
      getSelfInfo: makeSelf,
    });
    const hub = createConnectWsHub({
      auth,
      player,
      getSelfInfo: makeSelf,
      buildStateSnapshot: () => makeState(1),
      getStreamingServers: () => [],
      canAcceptController: () => ({ ok: false, error: "CONNECT_ERR:BUSY:Desktop B" }),
    });
    const token = auth.issueTokenForPeer({
      id: "client-busy",
      name: "Desktop A",
      type: "desktop",
    });
    const handlers = hub.createHandlers("192.168.2.107");
    const mock = createMockWs();

    handlers.onOpen(new Event("open"), mock.ws);
    await handlers.onMessage(
      {
        data: JSON.stringify({
          type: "auth",
          token,
          clientId: "client-busy",
          clientName: "Desktop A",
          clientType: "desktop",
        }),
      } as MessageEvent,
      mock.ws,
    );

    expect(mock.sent).toEqual([{ type: "authError", error: "CONNECT_ERR:BUSY:Desktop B" }]);
    expect(mock.getClosed()).toEqual({
      code: CONNECT_WS_CLOSE_BUSY,
      reason: "CONNECT_ERR:BUSY:Desktop B",
    });
    expect(hub.getConnectedControllers()).toEqual([]);
    expect(auth.verifyToken(token)).toMatchObject({ id: "client-busy" });
  });

  it("分发播放与队列指令并返回 ack，replaceQueue 过滤 local 并遵守 2000 首上限", async () => {
    const { hub, player, issueToken } = setup();
    const token = issueToken("client-2");
    const handlers = hub.createHandlers();
    const mock = createMockWs();

    handlers.onOpen(new Event("open"), mock.ws);
    await handlers.onMessage(
      {
        data: JSON.stringify({
          type: "auth",
          token,
          clientId: "client-2",
          clientName: "Desktop A",
          clientType: "desktop",
        }),
      } as MessageEvent,
      mock.ws,
    );

    const sendCmd = (payload: Record<string, unknown>) =>
      handlers.onMessage(
        { data: JSON.stringify({ type: "cmd", ...payload }) } as MessageEvent,
        mock.ws,
      );

    await sendCmd({ cmdId: "1", action: "seek", positionMs: 42_000 });
    await sendCmd({ cmdId: "2", action: "setVolume", volume: 0.5 });
    await sendCmd({ cmdId: "3", action: "setPlayMode", repeat: "one", shuffle: "on" });
    await sendCmd({ cmdId: "4", action: "moveQueueItem", fromIndex: 0, toIndex: 2 });
    await sendCmd({ cmdId: "5", action: "removeFromQueue", index: 1 });
    await sendCmd({ cmdId: "6", action: "playAtIndex", index: 0 });
    await sendCmd({ cmdId: "7", action: "clearQueue" });
    await sendCmd({
      cmdId: "8",
      action: "replaceQueue",
      tracks: [
        { id: "loc-1", source: "local", title: "Local", artists: [], duration: 1000 },
        {
          id: "ncm-1",
          source: "netease",
          title: "Online",
          artists: [{ name: "A" }],
          duration: 2000,
        },
      ],
      startIndex: 1,
      positionMs: 500,
      autoPlay: true,
    });

    expect(player.seek).toHaveBeenCalledWith(42_000);
    expect(player.setVolume).toHaveBeenCalledWith(0.5);
    expect(player.setRepeat).toHaveBeenCalledWith("one");
    expect(player.setShuffle).toHaveBeenCalledWith("on");
    expect(player.moveQueueItem).toHaveBeenCalledWith(0, 2);
    expect(player.removeFromQueue).toHaveBeenCalledWith(1);
    expect(player.playAtIndex).toHaveBeenCalledWith(0);
    expect(player.clearQueue).toHaveBeenCalledOnce();
    expect(player.replaceQueue).toHaveBeenCalledWith({
      tracks: [expect.objectContaining({ id: "ncm-1", source: "netease" })],
      startIndex: 0,
      positionMs: 500,
      autoPlay: true,
    });

    // 超出 2000 首上限被拒绝
    const huge = Array.from({ length: CONNECT_MAX_QUEUE_LENGTH + 1 }, (_, i) => ({
      id: `t-${i}`,
      source: "netease",
      title: `T${i}`,
      artists: [],
      duration: 1000,
    }));
    await sendCmd({ cmdId: "9", action: "replaceQueue", tracks: huge });
    expect(mock.sent.at(-1)).toMatchObject({ type: "ack", cmdId: "9", ok: false });

    // 心动模式（带曲目列表，自动过滤 local 并透传 context）
    const ctx = {
      provider: "netease",
      originId: "123",
      originType: "playlist",
      originName: "我喜欢",
    };
    await sendCmd({
      cmdId: "10",
      action: "playHeartMode",
      tracks: [
        { id: "local:a", source: "local", title: "Local", artists: [], duration: 1000 },
        {
          id: "ncm-2",
          source: "netease",
          title: "Heart",
          artists: [{ name: "B" }],
          duration: 2000,
        },
      ],
      startIndex: 1,
      context: ctx,
    });
    expect(player.playHeartMode).toHaveBeenCalledWith({
      tracks: [expect.objectContaining({ id: "ncm-2", source: "netease" })],
      startIndex: 0,
      context: ctx,
    });
    expect(mock.sent.at(-1)).toMatchObject({ type: "ack", cmdId: "10", ok: true });

    // 心动模式（不传 tracks，委托被控端拉取）
    await sendCmd({ cmdId: "11", action: "playHeartMode", seedId: "seed-1" });
    expect(player.playHeartMode).toHaveBeenCalledWith({ seedId: "seed-1" });
    expect(mock.sent.at(-1)).toMatchObject({ type: "ack", cmdId: "11", ok: true });

    // 退出心动模式、私人 FM 与不喜欢
    await sendCmd({ cmdId: "12", action: "exitHeartMode" });
    expect(player.exitHeartMode).toHaveBeenCalledOnce();
    await sendCmd({
      cmdId: "13",
      action: "playPersonalFm",
      options: { mode: "SCENE_RCMD", submode: "FOCUS" },
    });
    expect(player.playPersonalFm).toHaveBeenCalledWith({ mode: "SCENE_RCMD", submode: "FOCUS" });
    await sendCmd({ cmdId: "14", action: "dislikeFm" });
    expect(player.dislikeFm).toHaveBeenCalledOnce();

    // playTrack 与 addToQueue 透传 context
    await sendCmd({
      cmdId: "15",
      action: "playTrack",
      track: { id: "ncm-3", source: "netease", title: "Single", artists: [], duration: 3000 },
      context: ctx,
    });
    expect(player.playTrack).toHaveBeenCalledWith(expect.objectContaining({ id: "ncm-3" }), ctx);
    await sendCmd({
      cmdId: "16",
      action: "addToQueue",
      tracks: [{ id: "ncm-4", source: "netease", title: "Next", artists: [], duration: 3000 }],
      position: "next",
      context: ctx,
    });
    expect(player.addToQueue).toHaveBeenCalledWith(
      [expect.objectContaining({ id: "ncm-4" })],
      "next",
      ctx,
    );
  });

  it("HTTP 握手接口不回传 verifyCode，且支持携带 requestId 提交对端 6 位码配对", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "splayer-connect-srv-pair-"));
    tempDirs.push(dir);
    let shownCode = "";
    const closedIds: string[] = [];
    const auth = createConnectAuthManager(path.join(dir, "connect.json"), {
      getSelfInfo: makeSelf,
      onPairRequest: (event) => {
        shownCode = event.verifyCode;
      },
      onPairRequestClosed: (id) => closedIds.push(id),
    });
    const routes = buildConnectRoutes({
      auth,
      getSelfInfo: makeSelf,
      buildStateSnapshot: () => makeState(1),
      getQueueSnapshot: async () => ({
        queueVersion: 1,
        tracks: [],
        total: 0,
        currentIndex: -1,
        offset: 0,
      }),
      getLyricSnapshot: () => ({ trackId: null, lyric: [], source: null, lyricOffsetMs: 0 }),
      searchOnline: async (o) => ({
        platform: o.platform,
        page: 1,
        total: 0,
        hasMore: false,
        tracks: [],
      }),
      searchLibrary: () => ({ total: 0, tracks: [] }),
    });

    const reqRes = await routes.request("/pair/request", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        clientId: "mac-1",
        clientName: "MacBook Pro",
        clientType: "desktop",
      }),
    });
    expect(reqRes.status).toBe(200);
    const reqJson = (await reqRes.json()) as { requestId: string; verifyCode?: string };
    expect(reqJson.verifyCode).toBeUndefined();
    expect(shownCode).toMatch(/^\d{6}$/);

    const confirmRes = await routes.request("/pair/confirm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        requestId: reqJson.requestId,
        code: shownCode,
        clientId: "mac-1",
        clientName: "MacBook Pro",
        clientType: "desktop",
      }),
    });
    expect(confirmRes.status).toBe(200);
    const confirmJson = (await confirmRes.json()) as { status: string; token?: string };
    expect(confirmJson.status).toBe("approved");
    expect(confirmJson.token).toBeTruthy();
    expect(closedIds).toContain(reqJson.requestId);
  });

  it("POST /pair/reciprocal 校验 Bearer Token 与设备身份并保存反向互信凭据", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "splayer-connect-srv-recip-"));
    tempDirs.push(dir);
    const onReciprocalPaired = vi.fn();
    const auth = createConnectAuthManager(path.join(dir, "connect.json"), {
      getSelfInfo: makeSelf,
    });
    const routes = buildConnectRoutes({
      auth,
      getSelfInfo: makeSelf,
      buildStateSnapshot: () => makeState(1),
      getQueueSnapshot: async () => ({
        queueVersion: 1,
        tracks: [],
        total: 0,
        currentIndex: -1,
        offset: 0,
      }),
      getLyricSnapshot: () => ({ trackId: null, lyric: [], source: null, lyricOffsetMs: 0 }),
      searchOnline: async (o) => ({
        platform: o.platform,
        page: 1,
        total: 0,
        hasMore: false,
        tracks: [],
      }),
      searchLibrary: () => ({ total: 0, tracks: [] }),
      onReciprocalPaired,
    });

    const tokenForMac = auth.issueTokenForPeer({
      id: "mac-1",
      name: "M2Pro",
      type: "desktop",
    });

    const unauthRes = await routes.request("/pair/reciprocal", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: "r".repeat(32),
        host: "192.168.2.107",
        port: 14560,
        device: { id: "mac-1", name: "M2Pro", type: "desktop" },
      }),
    });
    expect(unauthRes.status).toBe(401);

    const mismatchRes = await routes.request("/pair/reciprocal", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${tokenForMac}`,
      },
      body: JSON.stringify({
        token: "r".repeat(32),
        host: "192.168.2.107",
        port: 14560,
        device: { id: "other-device", name: "Fake", type: "desktop" },
      }),
    });
    expect(mismatchRes.status).toBe(403);

    const okRes = await routes.request("/pair/reciprocal", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${tokenForMac}`,
      },
      body: JSON.stringify({
        token: "r".repeat(32),
        host: "192.168.2.107",
        port: 14560,
        device: { id: "mac-1", name: "M2Pro", type: "desktop" },
      }),
    });
    expect(okRes.status).toBe(200);
    expect(auth.isOutgoingPaired("mac-1")).toBe(true);
    expect(auth.listTrustedDevices().find((d) => d.id === "mac-1")?.direction).toBe("mutual");
    expect(onReciprocalPaired).toHaveBeenCalledWith(
      expect.objectContaining({ id: "mac-1", name: "M2Pro", host: "192.168.2.107", port: 14560 }),
    );
  });
});
