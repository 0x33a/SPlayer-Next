import { execFile } from "node:child_process";
import dgram from "node:dgram";
import fs from "node:fs";
import os from "node:os";
import {
  CONNECT_MDNS_SERVICE_TYPE,
  CONNECT_PROTOCOL_VERSION,
  CONNECT_UDP_BROADCAST_PORT,
  type ConnectDeviceInfo,
  type ConnectDeviceType,
  type ConnectDiscoveredDevice,
} from "@shared/types/connect";
import { connectLog } from "@main/utils/logger";

const MDNS_ADDRESS = "224.0.0.251";
const MDNS_PORT = 5353;
const DNS_TYPE_A = 1;
const DNS_TYPE_PTR = 12;
const DNS_TYPE_TXT = 16;
const DNS_TYPE_SRV = 33;
const DNS_CLASS_IN = 1;
const DNS_CLASS_FLUSH = 0x8001;
const DEFAULT_TTL_SEC = 120;
const DEVICE_STALE_MS = 180_000;
const MAX_DISCOVERED_DEVICES = 64;
const PRUNE_INTERVAL_MS = 60_000;
const BROWSE_INTERVAL_MS = 30_000;
const ANNOUNCE_INTERVAL_MS = 60_000;
const MAX_ARP_HOSTS = 64;

/** 物理局域网 IPv4 接口及其子网定向广播地址 */
export interface LanInterfaceInfo {
  /** 本机接口 IPv4 地址 */
  address: string;
  /** 子网掩码 */
  netmask: string;
  /** 子网定向广播地址（如 192.168.2.255） */
  broadcast: string;
}

/** 将点分十进制 IPv4 转为 32 位无符号整数，非法返回 null */
const ipv4ToInt = (ip: string): number | null => {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
};

/** 将 32 位无符号整数还原为点分十进制 IPv4 */
const intToIpv4 = (value: number): string =>
  [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff].join(".");

/** 计算 IPv4 子网定向广播地址 */
const computeBroadcast = (address: string, netmask: string): string => {
  const addrInt = ipv4ToInt(address);
  const maskInt = ipv4ToInt(netmask);
  if (addrInt === null || maskInt === null) return "255.255.255.255";
  return intToIpv4((addrInt | (~maskInt >>> 0)) >>> 0);
};

/** UDP 14561 子网广播信标载荷 */
interface UdpBeaconPacket {
  v: number;
  kind: "query" | "announce" | "bye";
  device?: {
    id: string;
    name: string;
    type: ConnectDeviceType;
    port: number;
    protocolVersion: number;
    authRequired: boolean;
  };
}

/** 常见虚拟、隧道、桥接与代理网卡名模式 */
const VIRTUAL_INTERFACE_PATTERN =
  /^(?:utun|awdl|llw|bridge|lo|gif|stf|anpi|docker|veth|br-|virbr|tun|tap|tailscale|wg|zt|vboxnet|vmnet)|^ap\d+|vethernet|wsl|hyper-v|loopback|tailscale|wireguard|zerotier|clash|mihomo|sing-box|wintun|meta/i;

/**
 * 判断网卡名称是否属于虚拟、隧道或桥接接口
 * @param name - 操作系统报告的网卡名称
 * @returns 是否为非物理局域网接口
 */
const isVirtualInterfaceName = (name: string): boolean => VIRTUAL_INTERFACE_PATTERN.test(name);

/**
 * 判断 IPv4 地址是否属于链路本地或代理 Fake-IP 保留段
 * @param address - IPv4 地址字符串
 * @returns 是否应排除
 */
const isExcludedIpv4 = (address: string): boolean =>
  address.startsWith("169.254.") || address.startsWith("198.18.") || address.startsWith("198.19.");

/**
 * 计算私网 IPv4 排序权重（192.168 → 10 → 172.16-31 → 其他）
 * @param address - IPv4 地址字符串
 * @returns 排序权重，越小越优先
 */
const getIpv4Priority = (address: string): number => {
  if (address.startsWith("192.168.")) return 0;
  if (address.startsWith("10.")) return 1;
  if (address.startsWith("172.")) {
    const second = Number(address.split(".")[1]);
    if (second >= 16 && second <= 31) return 2;
  }
  return 3;
};

/**
 * 枚举可用于 Connect 广播与发现的局域网 IPv4 接口（含子网广播地址）
 * 优先返回物理网卡，仅当无物理网卡时回退到非保留段虚拟网卡
 * @param interfaces - 网卡信息表，默认读取 os.networkInterfaces()
 * @returns 按网段优先级排序的去重接口列表
 */
export const listLanInterfaces = (
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): LanInterfaceInfo[] => {
  const physical: LanInterfaceInfo[] = [];
  const virtual: LanInterfaceInfo[] = [];

  for (const [name, list] of Object.entries(interfaces)) {
    const isVirtual = isVirtualInterfaceName(name);
    for (const item of list ?? []) {
      if (item.family !== "IPv4" || item.internal || isExcludedIpv4(item.address)) continue;
      const entry: LanInterfaceInfo = {
        address: item.address,
        netmask: item.netmask,
        broadcast: computeBroadcast(item.address, item.netmask),
      };
      if (isVirtual) virtual.push(entry);
      else physical.push(entry);
    }
  }

  const chosen = physical.length > 0 ? physical : virtual;
  const seen = new Set<string>();
  const unique: LanInterfaceInfo[] = [];
  for (const entry of chosen) {
    if (seen.has(entry.address)) continue;
    seen.add(entry.address);
    unique.push(entry);
  }
  return unique.sort((a, b) => getIpv4Priority(a.address) - getIpv4Priority(b.address));
};

/**
 * 从 arp -a 或 /proc/net/arp 输出提取与本机同子网的单播 IPv4 邻居
 * @param output - 系统 ARP 表文本
 * @param localSubnets - 本机物理局域网接口列表
 * @returns 去重后的同子网邻居 IPv4 列表（最多 64 个）
 */
export const parseArpNeighbors = (
  output: string,
  localSubnets: Array<{ address: string; netmask: string }>,
): string[] => {
  const matches = output.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g) ?? [];
  const selfSet = new Set(localSubnets.map((s) => s.address));
  const result: string[] = [];
  const seen = new Set<string>();

  for (const ip of matches) {
    if (selfSet.has(ip) || seen.has(ip) || isExcludedIpv4(ip) || ip.startsWith("127.")) continue;
    const ipInt = ipv4ToInt(ip);
    if (ipInt === null) continue;
    // 排除组播（224.0.0.0/4）和全网广播
    const firstOctet = (ipInt >>> 24) & 0xff;
    if (firstOctet >= 224 || firstOctet === 0) continue;

    const inSameSubnet = localSubnets.some((subnet) => {
      const addrInt = ipv4ToInt(subnet.address);
      const maskInt = ipv4ToInt(subnet.netmask);
      if (addrInt === null || maskInt === null) return false;
      const network = (addrInt & maskInt) >>> 0;
      const broadcast = (network | (~maskInt >>> 0)) >>> 0;
      return (ipInt & maskInt) >>> 0 === network && ipInt !== network && ipInt !== broadcast;
    });
    if (!inSameSubnet) continue;

    seen.add(ip);
    result.push(ip);
    if (result.length >= MAX_ARP_HOSTS) break;
  }
  return result;
};

/**
 * 读取系统 ARP 缓存中与本机同子网的局域网邻居 IPv4 列表
 * @returns 邻居 IPv4 列表（失败时返回空数组）
 */
export const listSameSubnetArpHosts = (): Promise<string[]> => {
  const subnets = listLanInterfaces();
  if (subnets.length === 0) return Promise.resolve([]);

  if (process.platform === "linux") {
    try {
      const content = fs.readFileSync("/proc/net/arp", "utf-8");
      return Promise.resolve(parseArpNeighbors(content, subnets));
    } catch {
      return Promise.resolve([]);
    }
  }

  return new Promise((resolve) => {
    execFile("arp", ["-a"], { timeout: 2000, windowsHide: true }, (error, stdout) => {
      if (error || !stdout) {
        resolve([]);
        return;
      }
      resolve(parseArpNeighbors(stdout, subnets));
    });
  });
};

/**
 * 枚举可用于 Connect 广播与发现的局域网 IPv4 地址
 * 优先返回物理网卡地址，仅当无物理网卡时回退到非保留段虚拟网卡地址
 * @param interfaces - 网卡信息表，默认读取 os.networkInterfaces()
 * @returns 按网段优先级排序的去重 IPv4 列表
 */
export const listLanAddresses = (
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): string[] => listLanInterfaces(interfaces).map((item) => item.address);

/**
 * 获取优先展示与广播的局域网 IPv4 地址
 * 优先常见家用/企业网段，避免虚拟交换机与代理隧道抢占
 * @param interfaces - 网卡信息表，默认读取 os.networkInterfaces()
 * @returns IPv4 地址或 null
 */
export const getLanAddress = (
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): string | null => listLanAddresses(interfaces)[0] ?? null;

/** 编码 DNS 域名标签序列 */
const encodeName = (name: string): Buffer => {
  const clean = name.replace(/\.$/, "");
  if (!clean) return Buffer.from([0]);
  const parts = clean.split(".").map((label) => {
    const buf = Buffer.from(label, "utf8");
    const len = Math.min(buf.length, 63);
    return Buffer.concat([Buffer.from([len]), buf.subarray(0, len)]);
  });
  return Buffer.concat([...parts, Buffer.from([0])]);
};

/**
 * 解码 DNS 域名（带指针压缩保护，防止畸形包死循环）
 * @param packet - 完整 DNS 报文
 * @param offset - 起始偏移
 * @returns 解码后的域名与新偏移
 */
const decodeName = (packet: Buffer, offset: number): { name: string; nextOffset: number } => {
  const labels: string[] = [];
  let cursor = offset;
  let nextOffset = offset;
  let jumped = false;
  let jumps = 0;

  while (cursor < packet.length) {
    const len = packet[cursor];
    if (len === 0) {
      if (!jumped) nextOffset = cursor + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (cursor + 1 >= packet.length || ++jumps > 16) break;
      const pointer = ((len & 0x3f) << 8) | packet[cursor + 1];
      if (!jumped) nextOffset = cursor + 2;
      jumped = true;
      cursor = pointer;
      continue;
    }
    if (cursor + 1 + len > packet.length) break;
    labels.push(packet.subarray(cursor + 1, cursor + 1 + len).toString("utf8"));
    cursor += 1 + len;
    if (!jumped) nextOffset = cursor;
  }

  return { name: labels.join(".").toLowerCase(), nextOffset };
};

/** 编码 DNS 资源记录 */
const encodeRecord = (
  name: string,
  type: number,
  klass: number,
  ttl: number,
  rdata: Buffer,
): Buffer => {
  const header = Buffer.alloc(10);
  header.writeUInt16BE(type, 0);
  header.writeUInt16BE(klass, 2);
  header.writeUInt32BE(ttl, 4);
  header.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([encodeName(name), header, rdata]);
};

/** 构造 DNS 头部 */
const encodeHeader = (flags: number, qdCount: number, anCount: number, arCount = 0): Buffer => {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0);
  header.writeUInt16BE(flags, 2);
  header.writeUInt16BE(qdCount, 4);
  header.writeUInt16BE(anCount, 6);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(arCount, 10);
  return header;
};

/**
 * 编码 mDNS PTR 查询报文
 * @param serviceType - 服务类型（如 _splayer-connect._tcp.local.）
 * @returns DNS 查询报文
 */
export const encodeMdnsQuery = (serviceType = CONNECT_MDNS_SERVICE_TYPE): Buffer => {
  const questionTail = Buffer.alloc(4);
  questionTail.writeUInt16BE(DNS_TYPE_PTR, 0);
  questionTail.writeUInt16BE(DNS_CLASS_IN, 2);
  return Buffer.concat([encodeHeader(0x0000, 1, 0), encodeName(serviceType), questionTail]);
};

/**
 * 编码本机 Connect 服务的 mDNS 响应报文（TXT 仅包含约定元数据）
 * @param info - 本机设备信息
 * @param host - 局域网 IPv4 地址
 * @param ttl - 记录生存秒数，传 0 用于下线注销
 * @returns DNS 响应报文
 */
export const encodeMdnsResponse = (
  info: ConnectDeviceInfo,
  host: string,
  ttl = DEFAULT_TTL_SEC,
): Buffer => {
  const serviceName = CONNECT_MDNS_SERVICE_TYPE.replace(/\.$/, "");
  const safeInstance = info.id.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 32) || "splayer";
  const instanceName = `splayer-${safeInstance}.${serviceName}`;
  const hostName = `splayer-${safeInstance}.local`;

  const ptrData = encodeName(instanceName);
  const srvTail = Buffer.alloc(6);
  srvTail.writeUInt16BE(0, 0);
  srvTail.writeUInt16BE(0, 2);
  srvTail.writeUInt16BE(info.port, 4);
  const srvData = Buffer.concat([srvTail, encodeName(hostName)]);

  const txtEntries = [
    `v=${CONNECT_PROTOCOL_VERSION}`,
    `id=${info.id}`,
    `name=${info.name}`,
    `type=${info.type}`,
    `port=${info.port}`,
    "auth=required",
  ].map((entry) => {
    const buf = Buffer.from(entry, "utf8");
    const len = Math.min(buf.length, 255);
    return Buffer.concat([Buffer.from([len]), buf.subarray(0, len)]);
  });
  const txtData = Buffer.concat(txtEntries);

  const ipParts = host.split(".").map((part) => Number(part));
  const aData =
    ipParts.length === 4 && ipParts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
      ? Buffer.from(ipParts)
      : Buffer.from([127, 0, 0, 1]);

  const records = [
    encodeRecord(serviceName, DNS_TYPE_PTR, DNS_CLASS_IN, ttl, ptrData),
    encodeRecord(instanceName, DNS_TYPE_SRV, DNS_CLASS_FLUSH, ttl, srvData),
    encodeRecord(instanceName, DNS_TYPE_TXT, DNS_CLASS_FLUSH, ttl, txtData),
    encodeRecord(hostName, DNS_TYPE_A, DNS_CLASS_FLUSH, ttl, aData),
  ];

  return Buffer.concat([encodeHeader(0x8400, 0, records.length), ...records]);
};

/** 解析后的 mDNS 报文摘要 */
export interface ParsedMdnsPacket {
  /** 是否为查询本服务类型的报文 */
  asksForService: boolean;
  /** 解析出的发现设备（若包含有效 PTR/SRV/TXT） */
  devices: Array<{ device: ConnectDiscoveredDevice; ttl: number }>;
}

/**
 * 解析 mDNS 报文，提取服务查询标志与 Connect 设备信息
 * @param packet - UDP 收到的原始报文
 * @param fallbackHost - A 记录缺失时使用的来源 IPv4
 * @param nowMs - 当前时间戳（毫秒）
 * @returns 解析结果
 */
export const parseMdnsPacket = (
  packet: Buffer,
  fallbackHost: string,
  nowMs = Date.now(),
): ParsedMdnsPacket => {
  if (packet.length < 12) return { asksForService: false, devices: [] };
  const targetService = CONNECT_MDNS_SERVICE_TYPE.replace(/\.$/, "").toLowerCase();
  const qdCount = packet.readUInt16BE(4);
  const anCount = packet.readUInt16BE(6);
  const nsCount = packet.readUInt16BE(8);
  const arCount = packet.readUInt16BE(10);

  let offset = 12;
  let asksForService = false;
  for (let i = 0; i < qdCount && offset < packet.length; i++) {
    const qName = decodeName(packet, offset);
    offset = qName.nextOffset + 4;
    if (offset > packet.length) return { asksForService, devices: [] };
    if (qName.name === targetService) asksForService = true;
  }

  const ptrInstances = new Set<string>();
  const srvMap = new Map<string, { hostName: string; port: number; ttl: number }>();
  const txtMap = new Map<string, { data: Record<string, string>; ttl: number }>();
  const aMap = new Map<string, string>();

  const totalRecords = anCount + nsCount + arCount;
  for (let i = 0; i < totalRecords && offset < packet.length; i++) {
    const rName = decodeName(packet, offset);
    offset = rName.nextOffset;
    if (offset + 10 > packet.length) break;
    const type = packet.readUInt16BE(offset);
    const ttl = packet.readUInt32BE(offset + 4);
    const dataLen = packet.readUInt16BE(offset + 8);
    offset += 10;
    const rdataEnd = offset + dataLen;
    if (rdataEnd > packet.length) break;

    if (type === DNS_TYPE_PTR && rName.name === targetService) {
      const target = decodeName(packet, offset);
      if (target.name) ptrInstances.add(target.name);
    } else if (type === DNS_TYPE_SRV && dataLen >= 6) {
      const port = packet.readUInt16BE(offset + 4);
      const target = decodeName(packet, offset + 6);
      srvMap.set(rName.name, { hostName: target.name, port, ttl });
    } else if (type === DNS_TYPE_TXT) {
      const data: Record<string, string> = {};
      let cursor = offset;
      while (cursor < rdataEnd) {
        const len = packet[cursor++];
        if (cursor + len > rdataEnd) break;
        const entry = packet.subarray(cursor, cursor + len).toString("utf8");
        cursor += len;
        const eq = entry.indexOf("=");
        if (eq > 0) data[entry.slice(0, eq)] = entry.slice(eq + 1);
      }
      txtMap.set(rName.name, { data, ttl });
    } else if (type === DNS_TYPE_A && dataLen === 4) {
      aMap.set(
        rName.name,
        `${packet[offset]}.${packet[offset + 1]}.${packet[offset + 2]}.${packet[offset + 3]}`,
      );
    }
    offset = rdataEnd;
  }

  const devices: Array<{ device: ConnectDiscoveredDevice; ttl: number }> = [];
  for (const instance of ptrInstances) {
    const srv = srvMap.get(instance);
    const txt = txtMap.get(instance);
    if (!srv || !txt || !txt.data.id) continue;
    const protocolVersion = Number(txt.data.v ?? "1");
    const port = Number(txt.data.port ?? srv.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    const host = aMap.get(srv.hostName) ?? fallbackHost;
    const type = txt.data.type === "mobile" || txt.data.type === "web" ? txt.data.type : "desktop";
    devices.push({
      ttl: Math.min(srv.ttl, txt.ttl),
      device: {
        id: txt.data.id,
        name: txt.data.name || txt.data.id,
        type,
        host,
        port,
        protocolVersion: Number.isFinite(protocolVersion)
          ? protocolVersion
          : CONNECT_PROTOCOL_VERSION,
        authRequired: txt.data.auth !== "none",
        lastSeenAt: nowMs,
      },
    });
  }

  return { asksForService, devices };
};

/** 创建 mDNS 发现与广播控制器 */
export const createConnectDiscovery = (options: {
  getSelfInfo: () => ConnectDeviceInfo | null;
  onDevicesChanged: (devices: ConnectDiscoveredDevice[]) => void;
}) => {
  let socket: dgram.Socket | null = null;
  let broadcastSocket: dgram.Socket | null = null;
  let advertising = false;
  let startPromise: Promise<boolean> | null = null;
  let broadcastStarting = false;
  let generation = 0;
  let lastSendErrorKey: string | null = null;
  let pruneTimer: NodeJS.Timeout | null = null;
  let browseTimer: NodeJS.Timeout | null = null;
  let announceTimer: NodeJS.Timeout | null = null;
  const devices = new Map<string, ConnectDiscoveredDevice>();

  /** 记录去重后的 mDNS 异步发送错误，成功发送后重置 */
  const handleSendResult = (ifaceLabel: string, error: Error | null): void => {
    if (!error) {
      lastSendErrorKey = null;
      return;
    }
    const code = (error as NodeJS.ErrnoException).code ?? error.message;
    const key = `${ifaceLabel}:${code}`;
    if (key === lastSendErrorKey) return;
    lastSendErrorKey = key;
    connectLog.warn(`mDNS 多播发送失败 (${ifaceLabel}): ${error.message}`);
  };

  /** 广播当前设备列表 */
  const emitDevices = (): void => {
    options.onDevicesChanged(Array.from(devices.values()));
  };

  /** 在指定接口（或默认接口）发送 UDP 多播报文 */
  const sendMulticast = (packet: Buffer, iface?: string): void => {
    if (!socket) return;
    const targets = iface ? [iface] : listLanAddresses();
    if (targets.length === 0) {
      try {
        socket.send(packet, 0, packet.length, MDNS_PORT, MDNS_ADDRESS, (error) => {
          handleSendResult("default", error);
        });
      } catch (error) {
        handleSendResult("default", error instanceof Error ? error : new Error(String(error)));
      }
      return;
    }
    for (const addr of targets) {
      try {
        socket.setMulticastInterface(addr);
        socket.send(packet, 0, packet.length, MDNS_PORT, MDNS_ADDRESS, (error) => {
          handleSendResult(addr, error);
        });
      } catch (error) {
        handleSendResult(addr, error instanceof Error ? error : new Error(String(error)));
      }
    }
  };

  /** 通过 UDP 14561 子网广播信标发送 JSON 载荷 */
  const sendUdpBeacon = (payload: UdpBeaconPacket, targetBroadcast?: string): void => {
    if (!broadcastSocket) return;
    const raw = Buffer.from(JSON.stringify(payload), "utf8");
    const targets = targetBroadcast
      ? [targetBroadcast]
      : Array.from(new Set(listLanInterfaces().map((item) => item.broadcast)));
    if (targets.length === 0) targets.push("255.255.255.255");
    for (const addr of targets) {
      try {
        broadcastSocket.send(raw, 0, raw.length, CONNECT_UDP_BROADCAST_PORT, addr);
      } catch {}
    }
  };

  /** 按物理局域网网卡分别广播本机服务记录与对应 IPv4（mDNS + UDP 广播双发） */
  const announce = (ttl = DEFAULT_TTL_SEC): void => {
    const info = options.getSelfInfo();
    if (!info) return;
    const ifaces = listLanInterfaces();
    for (const iface of ifaces) {
      sendMulticast(encodeMdnsResponse(info, iface.address, ttl), iface.address);
      sendUdpBeacon(
        ttl === 0
          ? {
              v: CONNECT_PROTOCOL_VERSION,
              kind: "bye",
              device: {
                id: info.id,
                name: info.name,
                type: info.type,
                port: info.port,
                protocolVersion: info.protocolVersion,
                authRequired: info.authRequired,
              },
            }
          : {
              v: CONNECT_PROTOCOL_VERSION,
              kind: "announce",
              device: {
                id: info.id,
                name: info.name,
                type: info.type,
                port: info.port,
                protocolVersion: info.protocolVersion,
                authRequired: info.authRequired,
              },
            },
        iface.broadcast,
      );
    }
  };

  /** 发送主动浏览查询（mDNS + UDP 广播双发） */
  const browse = (): void => {
    sendMulticast(encodeMdnsQuery());
    sendUdpBeacon({ v: CONNECT_PROTOCOL_VERSION, kind: "query" });
  };

  /** 清理过期设备 */
  const prune = (): void => {
    const now = Date.now();
    let changed = false;
    for (const [id, device] of devices) {
      if (now - device.lastSeenAt > DEVICE_STALE_MS) {
        devices.delete(id);
        changed = true;
      }
    }
    if (changed) emitDevices();
  };

  /** 启动无冲突的 UDP 14561 子网广播信标套接字 */
  const startBroadcastSocket = (): void => {
    if (broadcastSocket || broadcastStarting) return;
    broadcastStarting = true;
    const currentGen = generation;
    const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
    sock.on("error", (error) => {
      connectLog.warn("UDP 广播发现套接字异常:", error.message);
      broadcastStarting = false;
      try {
        sock.close();
      } catch {}
      if (broadcastSocket === sock) broadcastSocket = null;
    });
    sock.on("message", (msg, rinfo) => {
      let packet: UdpBeaconPacket;
      try {
        packet = JSON.parse(msg.toString("utf8")) as UdpBeaconPacket;
      } catch {
        return;
      }
      if (!packet || packet.v !== CONNECT_PROTOCOL_VERSION) return;
      if (packet.kind === "query") {
        if (advertising) announce();
        return;
      }
      const d = packet.device;
      if (!d || typeof d.id !== "string" || !d.id) return;
      const selfId = options.getSelfInfo()?.id;
      if (d.id === selfId) return;
      if (packet.kind === "bye") {
        if (devices.delete(d.id)) emitDevices();
        return;
      }
      if (
        packet.kind === "announce" &&
        Number.isInteger(d.port) &&
        d.port >= 1 &&
        d.port <= 65535
      ) {
        if (!devices.has(d.id) && devices.size >= MAX_DISCOVERED_DEVICES) {
          const oldest = devices.keys().next().value;
          if (oldest) devices.delete(oldest);
        }
        devices.set(d.id, {
          id: d.id,
          name: d.name || d.id,
          type: d.type === "mobile" || d.type === "web" ? d.type : "desktop",
          host: rinfo.address,
          port: d.port,
          protocolVersion: d.protocolVersion || CONNECT_PROTOCOL_VERSION,
          authRequired: d.authRequired !== false,
          lastSeenAt: Date.now(),
          online: true,
        });
        emitDevices();
      }
    });
    sock.bind(CONNECT_UDP_BROADCAST_PORT, () => {
      broadcastStarting = false;
      if (currentGen !== generation) {
        try {
          sock.close();
        } catch {}
        return;
      }
      try {
        sock.setBroadcast(true);
      } catch (error) {
        connectLog.warn("开启 UDP 子网广播失败:", error);
      }
      broadcastSocket = sock;
      if (advertising) announce();
      browse();
    });
  };

  /** 启动 mDNS 与 UDP 广播双通道发现，可同时浏览与按需广播，并合并并发启动调用 */
  const start = async (shouldAdvertise: boolean): Promise<boolean> => {
    // 只在启用广播时提升状态，避免并发的 start(false) 覆盖已请求的广播
    if (shouldAdvertise) advertising = true;
    startBroadcastSocket();
    if (socket) {
      if (advertising) announce();
      browse();
      return true;
    }
    if (startPromise) {
      const ok = await startPromise;
      if (ok && shouldAdvertise) announce();
      return ok;
    }

    const currentGen = generation;
    startPromise = new Promise<boolean>((resolve) => {
      const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
      let settled = false;

      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        startPromise = null;
        resolve(ok);
      };

      sock.on("error", (error) => {
        connectLog.warn("mDNS 套接字异常:", error.message);
        if (!settled) {
          try {
            sock.close();
          } catch {}
          finish(false);
        }
      });

      sock.on("message", (msg, rinfo) => {
        const selfId = options.getSelfInfo()?.id;
        const parsed = parseMdnsPacket(msg, rinfo.address);
        if (parsed.asksForService && advertising) {
          announce();
        }
        let changed = false;
        for (const item of parsed.devices) {
          if (item.device.id === selfId) continue;
          if (item.ttl === 0) {
            if (devices.delete(item.device.id)) changed = true;
            continue;
          }
          if (!devices.has(item.device.id) && devices.size >= MAX_DISCOVERED_DEVICES) {
            const oldest = devices.keys().next().value;
            if (oldest) devices.delete(oldest);
          }
          devices.set(item.device.id, item.device);
          changed = true;
        }
        if (changed) emitDevices();
      });

      sock.bind(MDNS_PORT, () => {
        if (currentGen !== generation) {
          try {
            sock.close();
          } catch {}
          finish(false);
          return;
        }
        const lanAddresses = listLanAddresses();
        let joinedCount = 0;
        for (const addr of lanAddresses) {
          try {
            sock.addMembership(MDNS_ADDRESS, addr);
            joinedCount += 1;
          } catch (error) {
            connectLog.warn(`在网卡 ${addr} 加入 mDNS 多播组失败:`, error);
          }
        }
        if (joinedCount === 0) {
          try {
            sock.addMembership(MDNS_ADDRESS);
          } catch (error) {
            connectLog.warn("加入 mDNS 多播组失败:", error);
          }
        }
        try {
          sock.setMulticastLoopback(true);
          sock.setMulticastTTL(255);
        } catch (error) {
          connectLog.warn("配置 mDNS 多播参数失败:", error);
        }
        socket = sock;
        connectLog.info(
          `Connect mDNS 发现已启动 (interfaces=${lanAddresses.join(",") || "default"})`,
        );
        if (!pruneTimer) {
          pruneTimer = setInterval(prune, PRUNE_INTERVAL_MS);
          pruneTimer.unref?.();
        }
        if (!browseTimer) {
          browseTimer = setInterval(browse, BROWSE_INTERVAL_MS);
          browseTimer.unref?.();
        }
        if (!announceTimer) {
          announceTimer = setInterval(() => {
            if (advertising) announce();
          }, ANNOUNCE_INTERVAL_MS);
          announceTimer.unref?.();
        }
        if (advertising) announce();
        browse();
        finish(true);
      });
    });

    return startPromise;
  };

  /**
   * 切换本机是否对外广播服务，不影响常驻浏览扫描
   * @param enabled - 是否广播本机服务记录
   */
  const setAdvertising = (enabled: boolean): void => {
    if (advertising === enabled) return;
    if (enabled) {
      advertising = true;
      announce(DEFAULT_TTL_SEC);
      browse();
    } else {
      announce(0);
      advertising = false;
    }
  };

  /** 停止广播与浏览，发送 goodbye 报文并释放套接字 */
  const stop = (): void => {
    generation += 1;
    startPromise = null;
    broadcastStarting = false;
    lastSendErrorKey = null;
    if (advertising) announce(0);
    advertising = false;
    if (pruneTimer) {
      clearInterval(pruneTimer);
      pruneTimer = null;
    }
    if (browseTimer) {
      clearInterval(browseTimer);
      browseTimer = null;
    }
    if (announceTimer) {
      clearInterval(announceTimer);
      announceTimer = null;
    }
    if (socket) {
      try {
        socket.close();
      } catch {}
      socket = null;
    }
    if (broadcastSocket) {
      try {
        broadcastSocket.close();
      } catch {}
      broadcastSocket = null;
    }
    if (devices.size > 0) {
      devices.clear();
      emitDevices();
    }
  };

  /**
   * 并入一条外部探测到的设备（如 HTTP /info 兜底探测结果）
   * @param device - 在线设备信息
   */
  const upsertDevice = (device: ConnectDiscoveredDevice): void => {
    const selfId = options.getSelfInfo()?.id;
    if (device.id === selfId) return;
    if (!devices.has(device.id) && devices.size >= MAX_DISCOVERED_DEVICES) {
      const oldest = devices.keys().next().value;
      if (oldest) devices.delete(oldest);
    }
    devices.set(device.id, device);
    emitDevices();
  };

  /**
   * 清空陈旧缓存并保留指定在线设备（用于强制刷新）
   * @param preserveIds - 需要保留的设备 ID 集合（如当前已连接设备）
   */
  const resetDevices = (preserveIds?: ReadonlySet<string>): void => {
    let changed = false;
    for (const id of Array.from(devices.keys())) {
      if (preserveIds?.has(id)) continue;
      devices.delete(id);
      changed = true;
    }
    if (changed) emitDevices();
  };

  return {
    start,
    stop,
    browse,
    setAdvertising,
    upsertDevice,
    resetDevices,
    announce: () => announce(DEFAULT_TTL_SEC),
    getDevices: (): ConnectDiscoveredDevice[] => Array.from(devices.values()),
    isRunning: (): boolean => socket !== null || broadcastSocket !== null,
    isAdvertising: (): boolean => advertising && (socket !== null || broadcastSocket !== null),
  };
};
