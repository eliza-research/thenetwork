import { describe, expect, test } from "vitest";
import { isProxyHeader } from "../src/proxy.ts";

describe("platform-proxy-header-padded", () => {
  test("platform-proxy-header-padded", () => {
    expect(isProxyHeader(" x-network-proxy-ip")).toBe(true);
    expect(isProxyHeader("X-Ntwrk-Proxy-Ts ")).toBe(true);
    expect(isProxyHeader("x-forwarded-for")).toBe(false);
  });
});
