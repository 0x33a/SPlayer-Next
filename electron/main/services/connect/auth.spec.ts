import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONNECT_MAX_PAIR_ATTEMPTS, CONNECT_PAIR_TTL_MS } from "@shared/types/connect";
import { createConnectAuthManager, hashToken } from "./auth";

const tempDirs: string[] = [];

const makeStorageFile = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "splayer-connect-auth-"));
  tempDirs.push(dir);
  return path.join(dir, "connect.json");
};

const selfInfo = {
  id: "device-b",
  name: "Desktop B",
  type: "desktop" as const,
  protocolVersion: 1,
  appVersion: "1.2.1",
  port: 14560,
  authRequired: true,
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Connect 配对与 Token 管理", () => {
  it("路径 A：审批通过签发 256-bit Token，本地仅存哈希且可吊销", () => {
    const clock = 1000;
    const onPairRequest = vi.fn();
    const onPairRequestClosed = vi.fn();
    const onDeviceRevoked = vi.fn();
    const file = makeStorageFile();

    const auth = createConnectAuthManager(
      file,
      { getSelfInfo: () => selfInfo, onPairRequest, onPairRequestClosed, onDeviceRevoked },
      () => clock,
    );

    const req = auth.createPairRequest({
      clientId: "device-a",
      clientName: "Desktop A",
      clientType: "desktop",
    });
    // 6 位核对码仅在对端弹窗显示，绝不回传给发起端
    expect("verifyCode" in req).toBe(false);
    expect(onPairRequest).toHaveBeenCalledOnce();
    expect(onPairRequest.mock.calls[0]?.[0]?.verifyCode).toMatch(/^\d{6}$/);
    expect(auth.confirmPairRequest(req.requestId, "device-a").status).toBe("pending");

    expect(auth.respondPairRequest(req.requestId, true)).toBe(true);
    expect(onPairRequestClosed).toHaveBeenCalledWith(req.requestId);

    const confirm = auth.confirmPairRequest(req.requestId, "device-a");
    expect(confirm.status).toBe("approved");
    if (confirm.status !== "approved") return;
    expect(confirm.token.length).toBeGreaterThanOrEqual(40);

    // 磁盘仅保存 SHA-256 摘要，绝不落盘明文 Token
    const persisted = fs.readFileSync(file, "utf-8");
    expect(persisted).not.toContain(confirm.token);
    expect(persisted).toContain(hashToken(confirm.token));

    expect(auth.verifyAuthHeader(`Bearer ${confirm.token}`)?.id).toBe("device-a");
    expect(auth.verifyAuthHeader("Bearer wrong-token")).toBeNull();

    // 吊销后触发踢下线回调且 Token 立即失效
    expect(auth.revokeDevice("device-a")).toBe(true);
    expect(onDeviceRevoked).toHaveBeenCalledWith("device-a");
    expect(auth.verifyToken(confirm.token)).toBeNull();
  });

  it("握手后输入对端弹窗显示的 6 位码可直接完成配对并关闭弹窗，错误 5 次锁定", () => {
    const clock = 2000;
    const onPairRequest = vi.fn();
    const onPairRequestClosed = vi.fn();
    const auth = createConnectAuthManager(
      makeStorageFile(),
      { getSelfInfo: () => selfInfo, onPairRequest, onPairRequestClosed },
      () => clock,
    );

    const req = auth.createPairRequest({
      clientId: "device-x",
      clientName: "Mac X",
      clientType: "desktop",
    });
    const peerCode = onPairRequest.mock.calls[0]?.[0]?.verifyCode as string;
    expect(peerCode).toMatch(/^\d{6}$/);

    const ok = auth.confirmWithCode({
      requestId: req.requestId,
      code: peerCode,
      clientId: "device-x",
      clientName: "Mac X",
      clientType: "desktop",
    });
    expect(ok.status).toBe("approved");
    expect(onPairRequestClosed).toHaveBeenCalledWith(req.requestId);

    const req2 = auth.createPairRequest({
      clientId: "device-y",
      clientName: "Mac Y",
      clientType: "desktop",
    });
    const peerCode2 = onPairRequest.mock.calls[1]?.[0]?.verifyCode as string;
    const wrong = peerCode2 === "000000" ? "111111" : "000000";
    for (let i = 1; i < CONNECT_MAX_PAIR_ATTEMPTS; i++) {
      expect(
        auth.confirmWithCode({
          requestId: req2.requestId,
          code: wrong,
          clientId: "device-y",
          clientName: "Mac Y",
          clientType: "desktop",
        }),
      ).toEqual({ status: "invalid", remainingAttempts: CONNECT_MAX_PAIR_ATTEMPTS - i });
    }
    expect(
      auth.confirmWithCode({
        requestId: req2.requestId,
        code: wrong,
        clientId: "device-y",
        clientName: "Mac Y",
        clientType: "desktop",
      }),
    ).toEqual({ status: "locked" });
    expect(onPairRequestClosed).toHaveBeenCalledWith(req2.requestId);
  });

  it("路径 A：拒绝与超时均返回对应状态", () => {
    let clock = 1000;
    const auth = createConnectAuthManager(
      makeStorageFile(),
      { getSelfInfo: () => selfInfo },
      () => clock,
    );

    const rejected = auth.createPairRequest({
      clientId: "a1",
      clientName: "A1",
      clientType: "desktop",
    });
    auth.respondPairRequest(rejected.requestId, false);
    expect(auth.confirmPairRequest(rejected.requestId, "a1")).toEqual({ status: "rejected" });

    const expired = auth.createPairRequest({
      clientId: "a2",
      clientName: "A2",
      clientType: "desktop",
    });
    clock += CONNECT_PAIR_TTL_MS + 1;
    expect(auth.confirmPairRequest(expired.requestId, "a2")).toEqual({ status: "expired" });
  });

  it("路径 B：正确配对码一次通过，连续错误 5 次锁定失效", () => {
    const clock = 5000;
    const auth = createConnectAuthManager(
      makeStorageFile(),
      { getSelfInfo: () => selfInfo },
      () => clock,
    );

    const info = auth.generatePairCode("192.168.1.20", 14560);
    expect(info.code).toMatch(/^\d{6}$/);
    expect(info.qrPayload).toContain("splayer-connect://pair?");
    expect(info.qrPayload).toContain(`code=${info.code}`);

    const wrongCode = info.code === "000000" ? "111111" : "000000";
    for (let i = 1; i < CONNECT_MAX_PAIR_ATTEMPTS; i++) {
      expect(
        auth.confirmWithCode({
          code: wrongCode,
          clientId: "attacker",
          clientName: "Bad",
          clientType: "desktop",
        }),
      ).toEqual({ status: "invalid", remainingAttempts: CONNECT_MAX_PAIR_ATTEMPTS - i });
    }
    expect(
      auth.confirmWithCode({
        code: wrongCode,
        clientId: "attacker",
        clientName: "Bad",
        clientType: "desktop",
      }),
    ).toEqual({ status: "locked" });
    // 锁定后即使提交正确配对码也必须拒绝
    expect(
      auth.confirmWithCode({
        code: info.code,
        clientId: "real",
        clientName: "Real",
        clientType: "desktop",
      }),
    ).toEqual({ status: "locked" });

    const nextInfo = auth.generatePairCode("192.168.1.20", 14560);
    const ok = auth.confirmWithCode({
      code: nextInfo.code,
      clientId: "real",
      clientName: "Real",
      clientType: "desktop",
    });
    expect(ok.status).toBe("approved");
  });

  it("路径 B：超时后配对码过期", () => {
    let clock = 1000;
    const auth = createConnectAuthManager(
      makeStorageFile(),
      { getSelfInfo: () => selfInfo },
      () => clock,
    );
    const info = auth.generatePairCode("192.168.1.20", 14560);
    clock += CONNECT_PAIR_TTL_MS + 10;
    expect(
      auth.confirmWithCode({
        code: info.code,
        clientId: "a",
        clientName: "A",
        clientType: "desktop",
      }),
    ).toEqual({ status: "expired" });
  });

  it("合并入站与出站已配对设备标记信任方向，吊销时双向清除", () => {
    const auth = createConnectAuthManager(makeStorageFile(), { getSelfInfo: () => selfInfo });
    // 仅入站
    auth.issueTokenForPeer({ id: "in-only", name: "In Only", type: "desktop" });
    // 仅出站
    auth.saveOutgoingToken({
      deviceId: "out-only",
      deviceName: "Out Only",
      host: "192.168.2.10",
      port: 14560,
      token: "t".repeat(40),
      pairedAt: 100,
    });
    // 双向
    auth.issueTokenForPeer({ id: "both", name: "Both", type: "desktop" });
    auth.saveOutgoingToken({
      deviceId: "both",
      deviceName: "Both",
      host: "192.168.2.20",
      port: 14560,
      token: "b".repeat(40),
      pairedAt: 200,
    });

    const list = auth.listTrustedDevices();
    expect(list.find((d) => d.id === "in-only")?.direction).toBe("incoming");
    expect(list.find((d) => d.id === "out-only")).toMatchObject({
      direction: "outgoing",
      host: "192.168.2.10",
      port: 14560,
    });
    expect(list.find((d) => d.id === "both")?.direction).toBe("mutual");
    expect(auth.hasIncomingTrust("both")).toBe(true);
    expect(auth.hasIncomingTrust("out-only")).toBe(false);

    expect(auth.revokeDevice("both")).toBe(true);
    expect(auth.isOutgoingPaired("both")).toBe(false);
    expect(auth.hasIncomingTrust("both")).toBe(false);

    expect(auth.revokeDevice("out-only")).toBe(true);
    expect(auth.isOutgoingPaired("out-only")).toBe(false);
  });
});
