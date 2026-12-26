import { Hono } from "hono";
import { z, ZodError } from "zod/v4";
import type {
  ConnectDeviceInfo,
  ConnectDiscoveredDevice,
  ConnectLyricSnapshot,
  ConnectQueueSnapshot,
  ConnectStateSnapshot,
  ConnectTrustedDevice,
} from "@shared/types/connect";
import { CONNECT_PROTOCOL_VERSION } from "@shared/types/connect";
import type { OnlineSearchOptions, OnlineSearchResult } from "@shared/types/music";
import type { Track } from "@shared/types/player";
import type { ConnectAuthManager } from "./auth";

/** HTTP 路由依赖 */
export interface ConnectRoutesDeps {
  auth: ConnectAuthManager;
  getSelfInfo: () => ConnectDeviceInfo;
  buildStateSnapshot: () => ConnectStateSnapshot;
  getQueueSnapshot: (offset: number, limit: number) => Promise<ConnectQueueSnapshot>;
  getLyricSnapshot: () => ConnectLyricSnapshot;
  searchOnline: (options: OnlineSearchOptions) => Promise<OnlineSearchResult>;
  searchLibrary: (query: string, limit: number) => { total: number; tracks: Track[] };
  /** 收到已认证对端发来的反向互信凭据后触发 */
  onReciprocalPaired?: (device: ConnectDiscoveredDevice) => void;
}

const reciprocalPairBodySchema = z.object({
  token: z.string().min(16).max(512),
  host: z.string().min(1).max(255).optional(),
  port: z.number().int().min(1).max(65535),
  device: z.object({
    id: z.string().min(1).max(128),
    name: z.string().min(1).max(128),
    type: z.enum(["desktop", "web", "mobile"]),
    protocolVersion: z.number().int().min(1).optional(),
    appVersion: z.string().max(64).optional(),
    authRequired: z.boolean().optional(),
  }),
});

const pairRequestBodySchema = z.object({
  clientId: z.string().min(1).max(128),
  clientName: z.string().min(1).max(128),
  clientType: z.enum(["desktop", "web", "mobile"]),
});

const pairConfirmBodySchema = z.union([
  z.object({
    code: z.string().min(6).max(6),
    requestId: z.string().min(1).max(128).optional(),
    clientId: z.string().min(1).max(128),
    clientName: z.string().min(1).max(128),
    clientType: z.enum(["desktop", "web", "mobile"]),
  }),
  z.object({
    requestId: z.string().min(1).max(128),
    clientId: z.string().min(1).max(128),
  }),
]);

/**
 * 构建 /connect/v1/* HTTP 路由
 * @param deps - 鉴权与业务查询依赖
 * @returns Hono 子路由
 */
export const buildConnectRoutes = (deps: ConnectRoutesDeps): Hono => {
  const api = new Hono();

  api.get("/info", (c) => c.json(deps.getSelfInfo()));

  api.post("/pair/request", async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = pairRequestBodySchema.safeParse(body);
    if (!parsed.success) return c.json({ error: "invalid pair request" }, 400);
    return c.json(deps.auth.createPairRequest(parsed.data));
  });

  api.post("/pair/confirm", async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = pairConfirmBodySchema.safeParse(body);
    if (!parsed.success) return c.json({ error: "invalid pair confirm" }, 400);

    const data = parsed.data;
    if ("code" in data) {
      const result = deps.auth.confirmWithCode(data);
      if (result.status === "locked") return c.json(result, 429);
      if (result.status === "expired") return c.json(result, 410);
      if (result.status === "invalid") return c.json(result, 401);
      if (result.status === "rejected") return c.json(result, 403);
      return c.json(result);
    }

    const result = deps.auth.confirmPairRequest(data.requestId, data.clientId);
    const status = result.status === "expired" ? 410 : result.status === "rejected" ? 403 : 200;
    return c.json(result, status);
  });

  // 除 info 与配对接口外，其余业务接口全部要求 Bearer Token
  api.use("/*", async (c, next) => {
    const trusted = deps.auth.verifyAuthHeader(c.req.header("authorization"));
    if (!trusted) return c.json({ error: "unauthorized" }, 401);
    c.set("trustedDevice" as never, trusted as never);
    await next();
    return;
  });

  // 双向互信：已通过 Bearer Token 认证的对端可顺带交换独立反向 Token
  api.post("/pair/reciprocal", async (c) => {
    const trusted = c.get("trustedDevice" as never) as ConnectTrustedDevice | undefined;
    const body = await c.req.json().catch(() => null);
    const parsed = reciprocalPairBodySchema.safeParse(body);
    if (!parsed.success) return c.json({ error: "invalid reciprocal pair payload" }, 400);
    if (!trusted || trusted.id !== parsed.data.device.id) {
      return c.json({ error: "device identity mismatch" }, 403);
    }

    const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)
      ?.incoming;
    const rawRemote = incoming?.socket?.remoteAddress;
    const remoteHost = rawRemote?.startsWith("::ffff:") ? rawRemote.slice(7) : rawRemote;
    const host = remoteHost && remoteHost !== "::1" ? remoteHost : (parsed.data.host ?? "");
    if (!host) return c.json({ error: "missing peer host" }, 400);

    const now = Date.now();
    deps.auth.saveOutgoingToken({
      deviceId: parsed.data.device.id,
      deviceName: parsed.data.device.name,
      host,
      port: parsed.data.port,
      token: parsed.data.token,
      pairedAt: now,
    });
    deps.onReciprocalPaired?.({
      id: parsed.data.device.id,
      name: parsed.data.device.name,
      type: parsed.data.device.type,
      host,
      port: parsed.data.port,
      protocolVersion: parsed.data.device.protocolVersion ?? CONNECT_PROTOCOL_VERSION,
      authRequired: parsed.data.device.authRequired ?? true,
      lastSeenAt: now,
      paired: true,
      online: true,
    });
    return c.json({ ok: true });
  });

  api.get("/state", (c) => c.json(deps.buildStateSnapshot()));

  api.get("/queue", async (c) => {
    const rawOffset = c.req.query("offset");
    const rawLimit = c.req.query("limit");
    const offset = rawOffset === undefined ? 0 : Number(rawOffset);
    const limit = rawLimit === undefined ? 100 : Number(rawLimit);
    if (
      !Number.isInteger(offset) ||
      offset < 0 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100
    ) {
      return c.json({ error: "invalid offset or limit" }, 400);
    }
    try {
      return c.json(await deps.getQueueSnapshot(offset, limit));
    } catch (error) {
      return c.json(
        { error: error instanceof Error ? error.message : String(error) },
        error instanceof ZodError ? 400 : 500,
      );
    }
  });

  api.get("/lyrics", (c) => c.json(deps.getLyricSnapshot()));

  api.get("/search", async (c) => {
    const platform = c.req.query("platform") ?? "netease";
    const query = c.req.query("q") ?? c.req.query("query") ?? "";
    const page = Number(c.req.query("page") ?? "1");
    const limit = Number(c.req.query("limit") ?? "20");
    try {
      const result = await deps.searchOnline({
        platform: platform as OnlineSearchOptions["platform"],
        query,
        page: Number.isFinite(page) ? page : 1,
        limit: Number.isFinite(limit) ? limit : 20,
      });
      return c.json(result);
    } catch (error) {
      return c.json(
        { error: error instanceof Error ? error.message : String(error) },
        error instanceof ZodError ? 400 : 500,
      );
    }
  });

  api.get("/library/search", (c) => {
    const query = c.req.query("q") ?? c.req.query("query") ?? "";
    const limit = Number(c.req.query("limit") ?? "20");
    try {
      return c.json(deps.searchLibrary(query, Number.isFinite(limit) ? limit : 20));
    } catch (error) {
      return c.json(
        { error: error instanceof Error ? error.message : String(error) },
        error instanceof ZodError ? 400 : 500,
      );
    }
  });

  return api;
};
