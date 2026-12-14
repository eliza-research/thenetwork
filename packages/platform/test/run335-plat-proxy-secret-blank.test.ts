import { describe, expect, test } from "vitest";
import { signProxyHeaders, verifyProxyHeaders } from "../src/proxy.ts";

describe("plat-proxy-secret-blank", () => {
  test("plat-proxy-secret-blank", async () => {
    const facts = { method: "GET", path: "/api/x", host: "slop.date", ip: "1.2.3.4", ts: 1000 };
    const blank = await signProxyHeaders("   ", facts); const req = new Request("https://slop.date/api/x", { headers: blank });
    expect(await verifyProxyHeaders(req, "   ", 1000)).toBeUndefined();
    const real = await signProxyHeaders("real-secret", facts); expect(await verifyProxyHeaders(new Request("https://slop.date/api/x", { headers: real }), "real-secret", 1000)).toEqual({ ip: "1.2.3.4", host: "slop.date" });
  });
});
