import { describe, expect, it, vi } from "vitest";

vi.mock("@main/utils/logger", () => ({
  connectLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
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
