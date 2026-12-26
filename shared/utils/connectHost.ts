export interface ParsedConnectHost {
  host: string;
  port?: number;
}

const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "ws:", "wss:"]);

/**
 * 解析并规范化 Connect 主机地址，兼容带协议前缀、端口或路径的输入
 * @param rawHost - 用户或外部传入的原始主机地址
 * @returns 规范化后的主机名与可选端口，输入无效时返回 null
 */
export const parseConnectHost = (rawHost: string): ParsedConnectHost | null => {
  const trimmed = rawHost.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;

  const hasScheme = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed);
  let candidate: string;
  if (hasScheme) {
    candidate = trimmed;
  } else if (
    !trimmed.startsWith("[") &&
    trimmed.includes(":") &&
    trimmed.indexOf(":") !== trimmed.lastIndexOf(":")
  ) {
    // 无协议且包含多个冒号时按裸 IPv6 地址补全方括号
    candidate = `http://[${trimmed}]`;
  } else {
    candidate = `http://${trimmed}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol) || !parsed.hostname) return null;

  if (parsed.port) {
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host: parsed.hostname, port };
  }

  return { host: parsed.hostname };
};
