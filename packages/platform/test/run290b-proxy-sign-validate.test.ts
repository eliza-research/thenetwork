import { describe, expect, it } from "vitest";
import { signProxyHeaders, verifyProxyHeaders } from "../src/proxy.ts";
describe("signProxyHeaders validation", () => {
  it("refuses blank/whitespace facts and signs a real request", async () => {
    await expect(signProxyHeaders("s", { method: "GET", path: "/x", host: "evil\nx", ip: "1.2.3.4", ts: 100 })).rejects.toThrow(/proxy facts/);
    await expect(signProxyHeaders("s", { method: "GET", path: "/x", host: "a.example", ip: "", ts: 100 })).rejects.toThrow(/proxy facts/);
    const headers = await signProxyHeaders("s", { method: "GET", path: "/x", host: "a.example", ip: "1.2.3.4", ts: 100 });
    const req = new Request("https://a.example/x", { headers });
    expect(await verifyProxyHeaders(req, "s", 100)).toEqual({ ip: "1.2.3.4", host: "a.example" });
  });
});
