import { describe, expect, test } from "vitest";
import { signProxyHeaders, PROXY_HEADERS } from "../src/proxy.ts";

describe("plat-proxy-fractional-ts", () => {
  test("plat-proxy-fractional-ts", async () => {
    const headers = await signProxyHeaders("secret", { method: "GET", path: "/api", host: "slop.date", ip: "203.0.113.7", ts: 1700000000.9 });
    expect(headers[PROXY_HEADERS.ts]).toBe("1700000000");
    const nanHeaders = await signProxyHeaders("secret", { method: "GET", path: "/api", host: "slop.date", ip: "203.0.113.7", ts: Number.NaN });
    expect(nanHeaders[PROXY_HEADERS.ts]).toBe("0");
    for (const ts of [1e21, -5, 9999999999999]) {
      const h = await signProxyHeaders("secret", { method: "GET", path: "/api", host: "slop.date", ip: "203.0.113.7", ts });
      expect(h[PROXY_HEADERS.ts]).toMatch(/^\d{1,12}$/);
    }
  });
});
