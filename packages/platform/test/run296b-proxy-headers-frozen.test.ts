import { describe, expect, test } from "vitest";
import { PROXY_HEADERS, signProxyHeaders, verifyProxyHeaders } from "../src/proxy.ts";

describe("proxy header names are frozen", () => {
  test("rewriting the export does not move the trusted header contract", async () => {
    expect(Object.isFrozen(PROXY_HEADERS)).toBe(true);
    expect(() => { (PROXY_HEADERS as { ip: string }).ip = "x-evil-ip"; }).toThrow();
    expect(PROXY_HEADERS.ip).toBe("x-network-proxy-ip");
    const facts = { method: "POST", path: "/api/auth/otp/start", host: "slop.date", ip: "203.0.113.5", ts: 1_700_000_000 };
    const signed = await signProxyHeaders("p".repeat(40), facts);
    expect(Object.keys(signed).sort()).toEqual([
      "x-network-proxy-host", "x-network-proxy-ip", "x-network-proxy-sig", "x-network-proxy-ts",
    ]);
    const req = new Request(`http://127.0.0.1:8790${facts.path}`, { method: "POST", headers: signed });
    expect(await verifyProxyHeaders(req, "p".repeat(40), facts.ts)).toEqual({ ip: facts.ip, host: facts.host });
  });
});
