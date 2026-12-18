import { describe, expect, test } from "vitest";
import { PROXY_HEADERS, proxySignature, signProxyHeaders, verifyProxyHeaders } from "../src/proxy.ts";

const SECRET = "p".repeat(40);

describe("proxy canonical form", () => {
  test("a line break in a signed field is refused at signing time", async () => {
    const base = { method: "GET", path: "/api/app", host: "slop.date", ip: "203.0.113.5", ts: 1_700_000_000 };
    expect(() => proxySignature(SECRET, { ...base, host: "slop.date\n203.0.113.5" })).toThrow(/line breaks/);
    expect(() => proxySignature(SECRET, { ...base, ip: "203.0.113.5\n1700000000" })).toThrow(/line breaks/);
    await expect(signProxyHeaders(SECRET, { method: "GET", path: "/api/app\nslop.date", host: "slop.date", ip: "203.0.113.5", ts: base.ts })).rejects.toThrow(/line breaks/);
  });

  test("ordinary facts still sign and verify", async () => {
    const t = Math.floor(Date.now() / 1000);
    const headers = await signProxyHeaders(SECRET, { method: "GET", path: "/api/app", host: "slop.date", ip: "203.0.113.5", ts: t });
    const req = new Request("http://127.0.0.1:8790/api/app", { headers });
    await expect(verifyProxyHeaders(req, SECRET, t)).resolves.toEqual({ ip: "203.0.113.5", host: "slop.date" });
    expect(headers[PROXY_HEADERS.host]).toBe("slop.date");
  });
});
