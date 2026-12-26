import { describe, expect, it, vi } from "vitest";
import { parseConnectHost } from "@shared/utils/connectHost";

vi.mock("@main/utils/logger", () => ({
  connectLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { describeConnectNetworkError } from "./client";

describe("parseConnectHost", () => {
  it("parses plain IPv4 and whitespace-padded hosts", () => {
    expect(parseConnectHost("192.168.2.237")).toEqual({ host: "192.168.2.237" });
    expect(parseConnectHost("  192.168.2.237  ")).toEqual({ host: "192.168.2.237" });
  });

  it("strips http/https schemes and paths", () => {
    expect(parseConnectHost("http://192.168.2.237")).toEqual({ host: "192.168.2.237" });
    expect(parseConnectHost("https://192.168.2.237/")).toEqual({ host: "192.168.2.237" });
    expect(parseConnectHost("http://192.168.2.237:14560/connect/v1")).toEqual({
      host: "192.168.2.237",
      port: 14560,
    });
  });

  it("parses embedded port, hostname, and IPv6 addresses", () => {
    expect(parseConnectHost("192.168.2.237:15000")).toEqual({
      host: "192.168.2.237",
      port: 15000,
    });
    expect(parseConnectHost("mac.local")).toEqual({ host: "mac.local" });
    expect(parseConnectHost("::1")).toEqual({ host: "[::1]" });
    expect(parseConnectHost("[::1]:14560")).toEqual({ host: "[::1]", port: 14560 });
  });

  it("rejects empty, invalid scheme, out-of-range port, or whitespace inputs", () => {
    expect(parseConnectHost("")).toBeNull();
    expect(parseConnectHost("http://")).toBeNull();
    expect(parseConnectHost("splayer-connect://pair?host=1.2.3.4")).toBeNull();
    expect(parseConnectHost("192.168.2.237:99999")).toBeNull();
    expect(parseConnectHost("192.168.2.237 bad")).toBeNull();
  });
});

describe("describeConnectNetworkError", () => {
  const makeErrnoError = (code: string, message = code): NodeJS.ErrnoException => {
    const err = new Error(message) as NodeJS.ErrnoException;
    err.code = code;
    return err;
  };

  it("maps AbortError and timeout causes to TIMEOUT", () => {
    const abortErr = new Error("aborted");
    abortErr.name = "AbortError";
    expect(describeConnectNetworkError("192.168.2.237:14560", abortErr)).toBe(
      "CONNECT_ERR:TIMEOUT:192.168.2.237:14560",
    );
    const undiciTimeout = new TypeError("fetch failed", {
      cause: makeErrnoError("UND_ERR_CONNECT_TIMEOUT"),
    });
    expect(describeConnectNetworkError("192.168.2.237:14560", undiciTimeout)).toBe(
      "CONNECT_ERR:TIMEOUT:192.168.2.237:14560",
    );
  });

  it("maps refused, unreachable, permission, and DNS errors", () => {
    expect(
      describeConnectNetworkError(
        "192.168.2.237:14560",
        new TypeError("fetch failed", { cause: makeErrnoError("ECONNREFUSED") }),
      ),
    ).toBe("CONNECT_ERR:REFUSED:192.168.2.237:14560");
    expect(describeConnectNetworkError("192.168.2.237:14560", makeErrnoError("EHOSTUNREACH"))).toBe(
      "CONNECT_ERR:UNREACHABLE:192.168.2.237:14560:EHOSTUNREACH",
    );
    expect(describeConnectNetworkError("[::1]:14560", makeErrnoError("EPERM"))).toBe(
      "CONNECT_ERR:UNREACHABLE:[::1]:14560:EPERM",
    );
    expect(describeConnectNetworkError("bad.local:14560", makeErrnoError("ENOTFOUND"))).toBe(
      "CONNECT_ERR:NOT_FOUND:bad.local:14560",
    );
  });

  it("falls back to NETWORK for unknown errors", () => {
    expect(describeConnectNetworkError("192.168.2.237:14560", new Error("boom"))).toBe(
      "CONNECT_ERR:NETWORK:192.168.2.237:14560:boom",
    );
  });
});
