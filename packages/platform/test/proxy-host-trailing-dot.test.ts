import { describe, expect, test } from "vitest";
import { signProxyHeaders, verifyProxyHeaders } from "../src/proxy.ts";

const secret = "test-secret";
const nowS = 1_800_000_000;

describe("proxy host trailing dot", () => {
  test("a signed trailing-dot host verifies as the canonical host", async () => {
    const headers = await signProxyHeaders(secret, { method: "GET", path: "/api/x", host: "Slop.Date.", ip: "203.0.113.9", ts: nowS });
    const req = new Request("https://backend.test/api/x", { headers });
    await expect(verifyProxyHeaders(req, secret, nowS)).resolves.toEqual({ ip: "203.0.113.9", host: "slop.date" });
  });

  test("a canonical host still verifies and a different host does not", async () => {
    const headers = await signProxyHeaders(secret, { method: "GET", path: "/api/x", host: "slop.date", ip: "203.0.113.9", ts: nowS });
    const req = new Request("https://backend.test/api/x", { headers });
    await expect(verifyProxyHeaders(req, secret, nowS)).resolves.toEqual({ ip: "203.0.113.9", host: "slop.date" });
    const forged = new Request("https://backend.test/api/x", { headers: { ...headers, "x-network-proxy-host": "evil.example." } });
    await expect(verifyProxyHeaders(forged, secret, nowS)).resolves.toBeUndefined();
  });
});
