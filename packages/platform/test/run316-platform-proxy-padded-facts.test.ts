import { describe, expect, test } from "vitest";
import { proxySignature, verifyProxyHeaders } from "../src/proxy.ts";

describe("platform-proxy-padded-facts", () => {
  test("platform-proxy-padded-facts", () => {
    const ts = 1_700_000_000;
    const sig = await proxySignature("s3cret", { method: "GET", path: "/api/me", host: " slop.date ", ip: "203.0.113.7", ts });
    const req = new Request("https://backend.example/api/me", { headers: { "x-network-proxy-ip": "203.0.113.7", "x-network-proxy-host": " slop.date ", "x-network-proxy-ts": String(ts), "x-network-proxy-sig": sig } });
    await expect(verifyProxyHeaders(req, "s3cret", ts)).resolves.toBeUndefined();
  });
});
