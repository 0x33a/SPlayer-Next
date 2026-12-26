import dgram from "node:dgram";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

const loggerMocks = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

vi.mock("@main/utils/logger", () => ({
  connectLog: loggerMocks,
}));

import {
  createConnectDiscovery,
  encodeMdnsQuery,
  encodeMdnsResponse,
  getLanAddress,
  listLanAddresses,
  listLanInterfaces,
  parseArpNeighbors,
  parseMdnsPacket,
} from "./discovery";

describe("Connect mDNS 编解码", () => {
  it("PTR 查询与响应往返解析正确且 TXT 仅包含约定字段", () => {
    const query = encodeMdnsQuery();
    expect(parseMdnsPacket(query, "192.168.1.5").asksForService).toBe(true);

    const response = encodeMdnsResponse(
      {
        id: "dev-123",
        name: "Studio PC",
        type: "desktop",
        protocolVersion: 1,
        appVersion: "1.2.1",
        port: 14560,
        authRequired: true,
      },
      "192.168.1.42",
      120,
    );
    const parsed = parseMdnsPacket(response, "192.168.1.99", 5000);
    expect(parsed.devices).toHaveLength(1);
    expect(parsed.devices[0]).toEqual({
      ttl: 120,
      device: {
        id: "dev-123",
        name: "Studio PC",
        type: "desktop",
        host: "192.168.1.42",
        port: 14560,
        protocolVersion: 1,
        authRequired: true,
        lastSeenAt: 5000,
      },
    });
  });

  it("支持 TTL=0 下线报文且安全处理畸形截断包", () => {
    const goodbye = encodeMdnsResponse(
      {
        id: "dev-bye",
        name: "Bye",
        type: "desktop",
        protocolVersion: 1,
        appVersion: "1.2.1",
        port: 14560,
        authRequired: true,
      },
      "192.168.1.42",
      0,
    );
    expect(parseMdnsPacket(goodbye, "192.168.1.42").devices[0]?.ttl).toBe(0);
    expect(parseMdnsPacket(Buffer.from([0, 1, 2]), "127.0.0.1")).toEqual({
      asksForService: false,
      devices: [],
    });
  });

  it("过滤 macOS/Windows 虚拟与保留段网卡并优先选中物理局域网网卡", () => {
    const makeInfo = (address: string, internal = false) => ({
      address,
      netmask: "255.255.255.0",
      family: "IPv4" as const,
      mac: "00:00:00:00:00:00",
      internal,
      cidr: `${address}/24`,
    });

    const mixedInterfaces = {
      lo0: [makeInfo("127.0.0.1", true)],
      utun0: [makeInfo("198.18.0.1")],
      awdl0: [makeInfo("169.254.10.20")],
      llw0: [makeInfo("169.254.10.21")],
      bridge100: [makeInfo("192.168.64.1")],
      tailscale0: [makeInfo("100.64.1.2")],
      "vEthernet (WSL)": [makeInfo("172.24.0.1")],
      en1: [makeInfo("172.16.8.9")],
      en2: [makeInfo("10.0.0.8")],
      en0: [makeInfo("192.168.31.100"), makeInfo("192.168.31.100")],
    };

    expect(listLanAddresses(mixedInterfaces)).toEqual(["192.168.31.100", "10.0.0.8", "172.16.8.9"]);
    expect(getLanAddress(mixedInterfaces)).toBe("192.168.31.100");
  });

  it("无物理网卡时回退到可用虚拟网卡且仍排除 Fake-IP 与链路本地段", () => {
    const makeInfo = (address: string) => ({
      address,
      netmask: "255.255.255.0",
      family: "IPv4" as const,
      mac: "00:00:00:00:00:00",
      internal: false,
      cidr: `${address}/24`,
    });

    const virtualOnly = {
      utun0: [makeInfo("198.18.0.1")],
      utun1: [makeInfo("198.19.0.1")],
      awdl0: [makeInfo("169.254.1.2")],
      tailscale0: [makeInfo("100.64.1.5")],
      bridge100: [makeInfo("192.168.64.1")],
    };

    expect(listLanAddresses(virtualOnly)).toEqual(["192.168.64.1", "100.64.1.5"]);
    expect(getLanAddress(virtualOnly)).toBe("192.168.64.1");
  });

  it("计算子网定向广播地址并从 ARP 表提取同子网单播邻居", () => {
    const ifaces = listLanInterfaces({
      en0: [
        {
          address: "192.168.2.237",
          netmask: "255.255.255.0",
          family: "IPv4",
          mac: "00:00:00:00:00:00",
          internal: false,
          cidr: "192.168.2.237/24",
        },
      ],
    });
    expect(ifaces).toEqual([
      {
        address: "192.168.2.237",
        netmask: "255.255.255.0",
        broadcast: "192.168.2.255",
      },
    ]);

    const arpOutput = [
      "Interface: 192.168.2.237 --- 0x11",
      "  192.168.2.1           44-f7-70-21-ba-9c     dynamic",
      "  192.168.2.107         6c-7e-67-c7-8c-c1     dynamic",
      "  192.168.2.237         aa-bb-cc-dd-ee-ff     dynamic",
      "  192.168.2.255         ff-ff-ff-ff-ff-ff     static",
      "  198.18.0.1            00-00-00-00-00-01     dynamic",
      "  224.0.0.251           01-00-5e-00-00-fb     static",
      "  10.0.0.5              00-00-00-00-00-02     dynamic",
    ].join("\n");

    expect(parseArpNeighbors(arpOutput, ifaces)).toEqual(["192.168.2.1", "192.168.2.107"]);
  });
});

describe("Connect mDNS 生命周期与错误处理", () => {
  const makeMockSocket = () => {
    let bindCb: (() => void) | null = null;
    let sendImpl: (
      buf: Buffer,
      offset: number,
      length: number,
      port: number,
      address: string,
      cb?: (error: Error | null) => void,
    ) => void = (_b, _o, _l, _p, _a, cb) => cb?.(null);

    const sock = Object.assign(new EventEmitter(), {
      bind: vi.fn((_port: number, cb: () => void) => {
        bindCb = cb;
      }),
      addMembership: vi.fn(),
      setBroadcast: vi.fn(),
      setMulticastLoopback: vi.fn(),
      setMulticastTTL: vi.fn(),
      setMulticastInterface: vi.fn(),
      send: vi.fn(
        (
          buf: Buffer,
          offset: number,
          length: number,
          port: number,
          address: string,
          cb?: (error: Error | null) => void,
        ) => {
          sendImpl(buf, offset, length, port, address, cb);
        },
      ),
      close: vi.fn(),
    });

    return {
      sock,
      triggerBind: () => bindCb?.(),
      setSendImpl: (fn: typeof sendImpl) => {
        sendImpl = fn;
      },
    };
  };

  it("并发 start(false) 与 start(true) 各只创建一次双通道套接字且保留广播状态", async () => {
    const broadcastMock = makeMockSocket();
    const mdnsMock = makeMockSocket();
    const createSpy = vi
      .spyOn(dgram, "createSocket")
      .mockReturnValueOnce(broadcastMock.sock as unknown as dgram.Socket)
      .mockReturnValueOnce(mdnsMock.sock as unknown as dgram.Socket);

    const discovery = createConnectDiscovery({
      getSelfInfo: () => ({
        id: "self-1",
        name: "Test Mac",
        type: "desktop",
        protocolVersion: 1,
        appVersion: "1.2.1",
        port: 14560,
        authRequired: true,
      }),
      onDevicesChanged: vi.fn(),
    });

    const p1 = discovery.start(false);
    const p2 = discovery.start(true);
    broadcastMock.triggerBind();
    mdnsMock.triggerBind();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1).toBe(true);
    expect(r2).toBe(true);
    expect(createSpy).toHaveBeenCalledTimes(2);
    expect(discovery.isRunning()).toBe(true);
    expect(discovery.isAdvertising()).toBe(true);
    discovery.stop();
  });

  it("bind 未完成时调用 stop() 会立即关闭双通道套接字且不标记为运行中", async () => {
    const broadcastMock = makeMockSocket();
    const mdnsMock = makeMockSocket();
    vi.spyOn(dgram, "createSocket")
      .mockReturnValueOnce(broadcastMock.sock as unknown as dgram.Socket)
      .mockReturnValueOnce(mdnsMock.sock as unknown as dgram.Socket);

    const discovery = createConnectDiscovery({
      getSelfInfo: () => null,
      onDevicesChanged: vi.fn(),
    });

    const p = discovery.start(false);
    discovery.stop();
    broadcastMock.triggerBind();
    mdnsMock.triggerBind();

    expect(await p).toBe(false);
    expect(broadcastMock.sock.close).toHaveBeenCalledTimes(1);
    expect(mdnsMock.sock.close).toHaveBeenCalledTimes(1);
    expect(discovery.isRunning()).toBe(false);
  });

  it("异步发送失败日志按接口与错误码去重并在发送成功后重置", async () => {
    const broadcastMock = makeMockSocket();
    const mdnsMock = makeMockSocket();
    vi.spyOn(dgram, "createSocket")
      .mockReturnValueOnce(broadcastMock.sock as unknown as dgram.Socket)
      .mockReturnValueOnce(mdnsMock.sock as unknown as dgram.Socket);

    const err = Object.assign(new Error("Host unreachable"), { code: "EHOSTUNREACH" });
    let shouldFail = true;
    mdnsMock.setSendImpl((_b, _o, _l, _p, _a, cb) => cb?.(shouldFail ? err : null));

    const discovery = createConnectDiscovery({
      getSelfInfo: () => null,
      onDevicesChanged: vi.fn(),
    });

    const p = discovery.start(false);
    broadcastMock.triggerBind();
    mdnsMock.triggerBind();
    await p;

    discovery.browse();
    discovery.browse();
    expect(loggerMocks.warn.mock.calls.length).toBe(1);

    shouldFail = false;
    discovery.browse();
    shouldFail = true;
    discovery.browse();
    expect(loggerMocks.warn.mock.calls.length).toBe(2);
    discovery.stop();
  });
});
