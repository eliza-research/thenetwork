import { describe, expect, test } from "vitest";
import { signProxyHeaders, verifyProxyHeaders } from "../src/proxy.ts";

describe("plat-proxy-verify-padded-facts", () => {
  test("plat-proxy-verify-padded-facts", async () => {
    const headers = await signProxyHeaders("secret", { method: "GET", path: "/api/x", host: "slop.date", ip: " 203.0.113.7 ", ts: 1000 }); const req = new Request("https://backend.example/api/x", { headers }); await expect(verifyProxyHeaders(req, "secret", 1000)).resolves.toBeUndefined();
    const headers2 = await signProxyHeaders("secret", { method: "GET", path: "/api/x", host: "slop.date", ip: "203.0.113.7", ts: 1000 }); const req2 = new Request("https://backend.example/api/x", { headers: headers2 }); await expect(verifyProxyHeaders(req2, "secret", 1000)).resolves.toEqual({ ip: "203.0.113.7", host: "slop.date" });
  });
});
