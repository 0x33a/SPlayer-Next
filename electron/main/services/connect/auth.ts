import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileSync as atomicWriteSync } from "atomically";
import {
  CONNECT_MAX_PAIR_ATTEMPTS,
  CONNECT_PAIR_TTL_MS,
  type ConnectDeviceInfo,
  type ConnectDeviceType,
  type ConnectOutgoingToken,
  type ConnectPairCodeInfo,
  type ConnectPairConfirmResponse,
  type ConnectPairRequestEvent,
  type ConnectPairRequestResponse,
  type ConnectTrustedDevice,
} from "@shared/types/connect";

/** 持久化在磁盘的已信任设备记录（仅保存 Token 哈希） */
interface StoredTrustedDevice {
  id: string;
  name: string;
  type: ConnectDeviceType;
  tokenHash: string;
  pairedAt: number;
  lastSeenAt: number;
}

/** 持久化文件结构 */
interface ConnectPersistData {
  deviceId: string;
  trustedDevices: StoredTrustedDevice[];
  outgoingTokens: ConnectOutgoingToken[];
}

/** 路径 A 待审批请求 */
interface PendingPairRequest {
  event: ConnectPairRequestEvent;
  status: "pending" | "approved" | "rejected";
  issuedToken?: string;
  attempts: number;
  locked: boolean;
}

/** 路径 B 活跃配对码 */
interface ActivePairCode {
  code: string;
  info: ConnectPairCodeInfo;
  attempts: number;
  locked: boolean;
}

/** 待审批请求上限，防止局域网洪泛耗尽内存 */
const MAX_PENDING_REQUESTS = 16;

/**
 * 计算 Token 的 SHA-256 十六进制摘要
 * @param token - 明文 Bearer Token
 * @returns SHA-256 摘要
 */
export const hashToken = (token: string): string =>
  createHash("sha256").update(token).digest("hex");

/**
 * 恒定时间比较两个摘要字符串
 * @param a - 摘要 A
 * @param b - 摘要 B
 * @returns 是否相等
 */
const safeEqualHex = (a: string, b: string): boolean => {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
};

/**
 * 生成 6 位数字核对码或配对码
 * @returns 零填充的 6 位数字字符串
 */
export const generateSixDigitCode = (): string => String(randomInt(0, 1_000_000)).padStart(6, "0");

/**
 * 生成 256-bit 随机 Bearer Token
 * @returns Base64URL 编码的 32 字节密钥
 */
export const generateBearerToken = (): string => randomBytes(32).toString("base64url");

/** 配对与信任存储的事件回调 */
export interface ConnectAuthHooks {
  /** 获取本机当前设备信息 */
  getSelfInfo: () => ConnectDeviceInfo;
  /** 路径 A 收到新的配对请求 */
  onPairRequest?: (event: ConnectPairRequestEvent) => void;
  /** 路径 A 请求关闭（审批完成/拒绝/过期） */
  onPairRequestClosed?: (requestId: string) => void;
  /** 已信任设备列表变更 */
  onTrustedDevicesChanged?: (devices: ConnectTrustedDevice[]) => void;
  /** 某个已信任设备被吊销 */
  onDeviceRevoked?: (deviceId: string) => void;
}

/** 创建 Connect 认证与配对管理器（便于单测隔离文件状态） */
export const createConnectAuthManager = (
  storageFile: string,
  hooks: ConnectAuthHooks,
  now: () => number = () => Date.now(),
) => {
  let cache: ConnectPersistData | null = null;
  const pendingRequests = new Map<string, PendingPairRequest>();
  let activeCode: ActivePairCode | null = null;

  /** 从磁盘加载持久化状态，首次使用时生成设备 ID */
  const load = (): ConnectPersistData => {
    if (cache) return cache;
    try {
      const parsed = JSON.parse(
        fs.readFileSync(storageFile, "utf-8"),
      ) as Partial<ConnectPersistData>;
      cache = {
        deviceId:
          typeof parsed.deviceId === "string" && parsed.deviceId.length > 0
            ? parsed.deviceId
            : randomUUID(),
        trustedDevices: Array.isArray(parsed.trustedDevices) ? parsed.trustedDevices : [],
        outgoingTokens: Array.isArray(parsed.outgoingTokens) ? parsed.outgoingTokens : [],
      };
    } catch {
      cache = {
        deviceId: randomUUID(),
        trustedDevices: [],
        outgoingTokens: [],
      };
      save(cache);
    }
    return cache;
  };

  /** 原子写入持久化状态 */
  const save = (data: ConnectPersistData): void => {
    const dir = path.dirname(storageFile);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    atomicWriteSync(storageFile, JSON.stringify(data, null, 2));
  };

  /** 清理过期的路径 A 请求 */
  const pruneRequests = (): void => {
    const current = now();
    for (const [id, entry] of pendingRequests) {
      if (entry.event.expiresAt <= current) {
        pendingRequests.delete(id);
        hooks.onPairRequestClosed?.(id);
      }
    }
  };

  /** 合并入站（trustedDevices）与出站（outgoingTokens）构建统一已配对设备列表（不含哈希与明文 Token） */
  const listTrustedDevices = (onlineIds?: ReadonlySet<string>): ConnectTrustedDevice[] => {
    const data = load();
    const map = new Map<string, ConnectTrustedDevice>();
    for (const item of data.trustedDevices) {
      map.set(item.id, {
        id: item.id,
        name: item.name,
        type: item.type,
        pairedAt: item.pairedAt,
        lastSeenAt: item.lastSeenAt,
        direction: "incoming",
        online: onlineIds?.has(item.id) ?? false,
      });
    }
    for (const out of data.outgoingTokens) {
      const existing = map.get(out.deviceId);
      if (existing) {
        existing.direction = "mutual";
        existing.host = out.host;
        existing.port = out.port;
        existing.lastSeenAt = Math.max(existing.lastSeenAt, out.pairedAt);
      } else {
        map.set(out.deviceId, {
          id: out.deviceId,
          name: out.deviceName || out.deviceId,
          type: "desktop",
          pairedAt: out.pairedAt,
          lastSeenAt: out.pairedAt,
          direction: "outgoing",
          host: out.host,
          port: out.port,
          online: onlineIds?.has(out.deviceId) ?? false,
        });
      }
    }
    return Array.from(map.values()).sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  };

  /** 签发新 Token 并写入或更新已信任设备记录 */
  const issueTokenForClient = (
    clientId: string,
    clientName: string,
    clientType: ConnectDeviceType,
  ): string => {
    const data = load();
    const token = generateBearerToken();
    const tokenHash = hashToken(token);
    const timestamp = now();
    const existing = data.trustedDevices.find((item) => item.id === clientId);
    if (existing) {
      existing.name = clientName;
      existing.type = clientType;
      existing.tokenHash = tokenHash;
      existing.lastSeenAt = timestamp;
    } else {
      data.trustedDevices.push({
        id: clientId,
        name: clientName,
        type: clientType,
        tokenHash,
        pairedAt: timestamp,
        lastSeenAt: timestamp,
      });
    }
    save(data);
    hooks.onTrustedDevicesChanged?.(listTrustedDevices());
    return token;
  };

  /** 返回本机持久化设备 ID */
  const getDeviceId = (): string => load().deviceId;

  /**
   * 校验明文 Token 是否匹配任一已信任设备，命中时更新最近活跃时间
   * @param token - 明文 Bearer Token
   * @returns 匹配的设备信息，未通过返回 null
   */
  const verifyToken = (token: string | undefined): ConnectTrustedDevice | null => {
    if (!token || token.length < 16) return null;
    const candidateHash = hashToken(token);
    const data = load();
    const matched = data.trustedDevices.find((item) => safeEqualHex(item.tokenHash, candidateHash));
    if (!matched) return null;
    matched.lastSeenAt = now();
    return {
      id: matched.id,
      name: matched.name,
      type: matched.type,
      pairedAt: matched.pairedAt,
      lastSeenAt: matched.lastSeenAt,
    };
  };

  /**
   * 从 HTTP Authorization 头提取并校验 Bearer Token
   * @param header - Authorization 请求头
   * @returns 匹配的设备信息，未通过返回 null
   */
  const verifyAuthHeader = (header: string | undefined): ConnectTrustedDevice | null => {
    if (!header) return null;
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (!match) return null;
    return verifyToken(match[1].trim());
  };

  /**
   * 吊销指定已配对设备（同时清除入站信任与出站凭据）并触发踢下线回调
   * @param deviceId - 设备 ID
   * @returns 是否确实移除了任一方向记录
   */
  const revokeDevice = (deviceId: string): boolean => {
    const data = load();
    const beforeIn = data.trustedDevices.length;
    const beforeOut = data.outgoingTokens.length;
    data.trustedDevices = data.trustedDevices.filter((item) => item.id !== deviceId);
    data.outgoingTokens = data.outgoingTokens.filter((item) => item.deviceId !== deviceId);
    if (data.trustedDevices.length === beforeIn && data.outgoingTokens.length === beforeOut) {
      return false;
    }
    save(data);
    hooks.onDeviceRevoked?.(deviceId);
    hooks.onTrustedDevicesChanged?.(listTrustedDevices());
    return true;
  };

  /**
   * 路径 A：创建等待本机一键确认的配对请求
   * @param client - 发起端设备元数据
   * @returns 请求 ID、6 位核对码与过期时间
   */
  const createPairRequest = (client: {
    clientId: string;
    clientName: string;
    clientType: ConnectDeviceType;
  }): ConnectPairRequestResponse => {
    pruneRequests();
    if (pendingRequests.size >= MAX_PENDING_REQUESTS) {
      const oldestKey = pendingRequests.keys().next().value;
      if (oldestKey) {
        pendingRequests.delete(oldestKey);
        hooks.onPairRequestClosed?.(oldestKey);
      }
    }
    const requestId = randomUUID();
    const verifyCode = generateSixDigitCode();
    const expiresAt = now() + CONNECT_PAIR_TTL_MS;
    const event: ConnectPairRequestEvent = {
      requestId,
      clientId: client.clientId,
      clientName: client.clientName,
      clientType: client.clientType,
      verifyCode,
      expiresAt,
    };
    pendingRequests.set(requestId, { event, status: "pending", attempts: 0, locked: false });
    hooks.onPairRequest?.(event);
    return { requestId, expiresAt };
  };

  /**
   * 路径 A：本机用户审批配对请求
   * @param requestId - 配对请求 ID
   * @param approved - 是否允许配对
   */
  const respondPairRequest = (requestId: string, approved: boolean): boolean => {
    pruneRequests();
    const entry = pendingRequests.get(requestId);
    if (!entry || entry.status !== "pending") return false;
    if (approved) {
      entry.issuedToken = issueTokenForClient(
        entry.event.clientId,
        entry.event.clientName,
        entry.event.clientType,
      );
      entry.status = "approved";
    } else {
      entry.status = "rejected";
    }
    hooks.onPairRequestClosed?.(requestId);
    return true;
  };

  /**
   * 路径 A：发起端查询或领取审批结果
   * @param requestId - 配对请求 ID
   * @param clientId - 发起端设备 ID（必须与请求一致）
   * @returns 配对确认结果
   */
  const confirmPairRequest = (requestId: string, clientId: string): ConnectPairConfirmResponse => {
    pruneRequests();
    const entry = pendingRequests.get(requestId);
    if (!entry || entry.event.clientId !== clientId) return { status: "expired" };
    if (entry.status === "pending") {
      return { status: "pending", expiresAt: entry.event.expiresAt };
    }
    pendingRequests.delete(requestId);
    if (entry.status === "rejected" || !entry.issuedToken) {
      return { status: "rejected" };
    }
    return {
      status: "approved",
      token: entry.issuedToken,
      device: hooks.getSelfInfo(),
    };
  };

  /**
   * 路径 B：生成 6 位配对码与二维码载荷
   * @param host - 本机展示用局域网 IP
   * @param port - 本机监听端口
   * @returns 配对码与二维码信息
   */
  const generatePairCode = (host: string, port: number): ConnectPairCodeInfo => {
    const self = hooks.getSelfInfo();
    const code = generateSixDigitCode();
    const expiresAt = now() + CONNECT_PAIR_TTL_MS;
    const params = new URLSearchParams({
      host,
      port: String(port),
      id: self.id,
      name: self.name,
      code,
    });
    const info: ConnectPairCodeInfo = {
      code,
      qrPayload: `splayer-connect://pair?${params.toString()}`,
      expiresAt,
      remainingAttempts: CONNECT_MAX_PAIR_ATTEMPTS,
      host,
      port,
    };
    activeCode = { code, info, attempts: 0, locked: false };
    return { ...info };
  };

  /** 作废当前配对码 */
  const cancelPairCode = (): void => {
    activeCode = null;
  };

  /**
   * 路径 B / 握手配对码校验（最多 5 次失败）
   * 优先匹配关联的待批握手请求（requestId 或同 clientId 最新 pending 请求），其次匹配主动生成的配对码
   * @param input - 配对码、可选握手请求 ID 与发起端元数据
   * @returns 配对确认结果
   */
  const confirmWithCode = (input: {
    code: string;
    requestId?: string;
    clientId: string;
    clientName: string;
    clientType: ConnectDeviceType;
  }): ConnectPairConfirmResponse => {
    pruneRequests();
    const submitted = Buffer.from(input.code.trim(), "utf8");
    const isCodeMatch = (expectedCode: string): boolean => {
      const expected = Buffer.from(expectedCode, "utf8");
      return expected.length === submitted.length && timingSafeEqual(expected, submitted);
    };

    const current = now();
    const hasActiveCode = activeCode !== null && activeCode.info.expiresAt > current;
    if (activeCode && !hasActiveCode) {
      activeCode = null;
    }

    // 定位对应的 pending 握手请求（优先按 requestId，否则取同 clientId 最新的一条）
    let pendingId: string | undefined;
    let pendingEntry: PendingPairRequest | undefined;
    if (input.requestId) {
      const candidate = pendingRequests.get(input.requestId);
      if (candidate && candidate.event.clientId === input.clientId) {
        pendingId = input.requestId;
        pendingEntry = candidate;
      }
    } else {
      for (const [id, entry] of pendingRequests) {
        if (entry.event.clientId === input.clientId && entry.status === "pending") {
          pendingId = id;
          pendingEntry = entry;
        }
      }
    }

    if (pendingEntry && pendingId) {
      if (pendingEntry.status !== "pending") {
        return pendingEntry.status === "rejected" ? { status: "rejected" } : { status: "expired" };
      }
      if (pendingEntry.locked) {
        // 若仍存在未被锁定的主动配对码，允许其兜底匹配
        if (hasActiveCode && activeCode && !activeCode.locked && isCodeMatch(activeCode.code)) {
          activeCode = null;
          pendingRequests.delete(pendingId);
          hooks.onPairRequestClosed?.(pendingId);
          const token = issueTokenForClient(input.clientId, input.clientName, input.clientType);
          return { status: "approved", token, device: hooks.getSelfInfo() };
        }
        return { status: "locked" };
      }
      if (isCodeMatch(pendingEntry.event.verifyCode)) {
        pendingRequests.delete(pendingId);
        hooks.onPairRequestClosed?.(pendingId);
        const token = issueTokenForClient(input.clientId, input.clientName, input.clientType);
        return { status: "approved", token, device: hooks.getSelfInfo() };
      }
      // 握手码未命中时，如主动生成的配对码恰好匹配则放行并关闭对端确认弹窗
      if (hasActiveCode && activeCode && !activeCode.locked && isCodeMatch(activeCode.code)) {
        activeCode = null;
        pendingRequests.delete(pendingId);
        hooks.onPairRequestClosed?.(pendingId);
        const token = issueTokenForClient(input.clientId, input.clientName, input.clientType);
        return { status: "approved", token, device: hooks.getSelfInfo() };
      }
      pendingEntry.attempts += 1;
      const remaining = Math.max(0, CONNECT_MAX_PAIR_ATTEMPTS - pendingEntry.attempts);
      if (remaining === 0) {
        pendingEntry.locked = true;
        hooks.onPairRequestClosed?.(pendingId);
        return { status: "locked" };
      }
      return { status: "invalid", remainingAttempts: remaining };
    }

    if (!activeCode) return { status: "expired" };
    if (activeCode.locked) return { status: "locked" };

    if (!isCodeMatch(activeCode.code)) {
      activeCode.attempts += 1;
      const remaining = Math.max(0, CONNECT_MAX_PAIR_ATTEMPTS - activeCode.attempts);
      activeCode.info.remainingAttempts = remaining;
      if (remaining === 0) {
        activeCode.locked = true;
        return { status: "locked" };
      }
      return { status: "invalid", remainingAttempts: remaining };
    }

    activeCode = null;
    const token = issueTokenForClient(input.clientId, input.clientName, input.clientType);
    return {
      status: "approved",
      token,
      device: hooks.getSelfInfo(),
    };
  };

  /**
   * 为刚完成配对的对端签发独立反向 Bearer Token（用于双向信任）
   * @param peer - 对端设备元数据
   * @returns 新签发的反向 Bearer Token
   */
  const issueTokenForPeer = (peer: { id: string; name: string; type: ConnectDeviceType }): string =>
    issueTokenForClient(peer.id, peer.name, peer.type);

  /** 判断是否已为指定设备签发入站信任 */
  const hasIncomingTrust = (deviceId: string): boolean =>
    load().trustedDevices.some((item) => item.id === deviceId);

  /** 保存控制端连接目标设备的 Bearer Token */
  const saveOutgoingToken = (entry: ConnectOutgoingToken): void => {
    const data = load();
    const index = data.outgoingTokens.findIndex((item) => item.deviceId === entry.deviceId);
    if (index >= 0) data.outgoingTokens[index] = entry;
    else data.outgoingTokens.push(entry);
    save(data);
    hooks.onTrustedDevicesChanged?.(listTrustedDevices());
  };

  /** 读取控制端保存的目标设备 Token */
  const getOutgoingToken = (deviceId: string): ConnectOutgoingToken | null =>
    load().outgoingTokens.find((item) => item.deviceId === deviceId) ?? null;

  /** 移除控制端保存的目标设备 Token */
  const removeOutgoingToken = (deviceId: string): void => {
    const data = load();
    const before = data.outgoingTokens.length;
    data.outgoingTokens = data.outgoingTokens.filter((item) => item.deviceId !== deviceId);
    if (data.outgoingTokens.length !== before) {
      save(data);
      hooks.onTrustedDevicesChanged?.(listTrustedDevices());
    }
  };

  /** 判断指定远端设备是否已配对（存在控制端凭据） */
  const isOutgoingPaired = (deviceId: string): boolean =>
    load().outgoingTokens.some((item) => item.deviceId === deviceId);

  /** 列出控制端已保存的远端设备凭据浅拷贝（用于强制刷新时直连探测） */
  const listOutgoingTokens = (): ConnectOutgoingToken[] =>
    load().outgoingTokens.map((item) => ({ ...item }));

  /** 关闭时清理内存中的临时配对状态 */
  const clearEphemeral = (): void => {
    for (const id of pendingRequests.keys()) {
      hooks.onPairRequestClosed?.(id);
    }
    pendingRequests.clear();
    activeCode = null;
  };

  return {
    getDeviceId,
    verifyToken,
    verifyAuthHeader,
    listTrustedDevices,
    revokeDevice,
    createPairRequest,
    respondPairRequest,
    confirmPairRequest,
    generatePairCode,
    cancelPairCode,
    confirmWithCode,
    saveOutgoingToken,
    getOutgoingToken,
    removeOutgoingToken,
    issueTokenForPeer,
    hasIncomingTrust,
    isOutgoingPaired,
    listOutgoingTokens,
    clearEphemeral,
  };
};

export type ConnectAuthManager = ReturnType<typeof createConnectAuthManager>;
