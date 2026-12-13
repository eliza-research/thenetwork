import { describe, expect, it } from "vitest";
import { signProxyHeaders, verifyProxyHeaders } from "../src/proxy.ts";
describe("proxy signing timestamp", () => {
  it("a fractional signing time verifies", async () => {
    const headers = await signProxyHeaders("secret", { method: "GET", path: "/api/x", host: "slop.date", ip: "203.0.113.9", ts: 1700000000.5 });
    expect(headers["x-network-proxy-ts"]).toBe("1700000000");
    const req = new Request("https://backend.example/api/x", { headers });
    await expect(verifyProxyHeaders(req, "secret", 1700000000)).resolves.toEqual({ ip: "203.0.113.9", host: "slop.date" });
  });
});
