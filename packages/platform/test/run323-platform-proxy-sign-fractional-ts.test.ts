import { describe, expect, test } from "vitest";
import { signProxyHeaders } from "../src/proxy.ts";

describe("platform-proxy-sign-fractional-ts", () => {
  test("platform-proxy-sign-fractional-ts", () => {
    const headers = await signProxyHeaders("secret", { method: "GET", path: "/", host: "slop.date", ip: "1.2.3.4", ts: 1000.9 }); expect(headers["x-network-proxy-ts"]).toBe("1000");
    await expect(signProxyHeaders("secret", { method: "GET", path: "/", host: "slop.date", ip: "1.2.3.4", ts: NaN })).rejects.toThrow();
  });
});
