import { describe, expect, test } from "vitest";
import { isProxyHeader } from "../src/proxy.ts";

describe("isProxyHeader separator spellings", () => {
  test("underscore, dot, case and padding spellings are proxy headers", () => {
    expect(isProxyHeader("x_network_proxy_ip")).toBe(true);
    expect(isProxyHeader("x.network.proxy.host")).toBe(true);
    expect(isProxyHeader("X_NTWRK_PROXY_SIG")).toBe(true);
    expect(isProxyHeader(" x-network-proxy-ts ")).toBe(true);
  });
  test("lookalike and ordinary headers are not proxy headers", () => {
    expect(isProxyHeader("x-network-proxy-ip")).toBe(true);
    expect(isProxyHeader("x-network-proxyx-ip")).toBe(false);
    expect(isProxyHeader("x-network-other-ip")).toBe(false);
    expect(isProxyHeader("content-type")).toBe(false);
  });
});
