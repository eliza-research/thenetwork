import { describe, expect, test } from "vitest";
import { isProxyHeader } from "../src/proxy.ts";

describe("plat-proxy-padded-header", () => {
  test("plat-proxy-padded-header", () => {
    expect(isProxyHeader(" x-network-proxy-ip ")).toBe(true);
    expect(isProxyHeader("X-Ntwrk-Proxy-Sig")).toBe(true);
    expect(isProxyHeader("x-forwarded-for")).toBe(false);
  });
});
