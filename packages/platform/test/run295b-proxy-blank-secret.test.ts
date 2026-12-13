import { describe, expect, test } from "vitest";
import { PROXY_HEADERS, proxySignature, signProxyHeaders, verifyProxyHeaders } from "../src/proxy.ts";

describe("proxy blank secret", () => {
  test("a whitespace-only secret cannot sign or verify", async () => {
    const facts = { method: "POST", path: "/api/auth/otp/start", host: "slop.date", ip: "203.0.113.5", ts: 1_700_000_000 };
    await expect(signProxyHeaders("   ", facts)).rejects.toThrow();
    const forged = {
      [PROXY_HEADERS.ip]: facts.ip,
      [PROXY_HEADERS.host]: facts.host,
      [PROXY_HEADERS.ts]: String(facts.ts),
      [PROXY_HEADERS.sig]: await proxySignature("   ", facts),
    };
    const req = new Request(`http://127.0.0.1:8790${facts.path}`, { method: "POST", headers: forged });
    expect(await verifyProxyHeaders(req, "   ", facts.ts)).toBeUndefined();
    const good = await signProxyHeaders("p".repeat(40), facts);
    const goodReq = new Request(`http://127.0.0.1:8790${facts.path}`, { method: "POST", headers: good });
    expect(await verifyProxyHeaders(goodReq, "p".repeat(40), facts.ts)).toEqual({ ip: facts.ip, host: facts.host });
  });
});
