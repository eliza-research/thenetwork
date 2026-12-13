import { describe, expect, it } from "vitest";
import { PROXY_HEADERS, signProxyHeaders, verifyProxyHeaders } from "../src/proxy.ts";

const secret = "p".repeat(40);

async function signedRequest(ts: number, key = secret): Promise<Request> {
  const headers = await signProxyHeaders(key, { method: "GET", path: "/api/x", host: "slop.date", ip: "203.0.113.7", ts });
  return new Request("https://slop.date/api/x", { headers });
}

describe("verifyProxyHeaders non-finite clock and blank secret", () => {
  it("refuses when nowS is NaN, so the 60s skew check cannot be bypassed", async () => {
    const req = await signedRequest(1_000_000);
    expect(await verifyProxyHeaders(req, secret, Number.NaN)).toBeUndefined();
    expect(await verifyProxyHeaders(req, secret, Number.POSITIVE_INFINITY)).toBeUndefined();
  });
  it("refuses a whitespace-only secret", async () => {
    const req = await signedRequest(1_000_000, "   ");
    expect(await verifyProxyHeaders(req, "   ", 1_000_000)).toBeUndefined();
  });
  it("still accepts a fresh, correctly signed request", async () => {
    const req = await signedRequest(1_000_000);
    expect((await verifyProxyHeaders(req, secret, 1_000_030))?.ip).toBe("203.0.113.7");
    expect(PROXY_HEADERS.ts).toBe("x-network-proxy-ts");
  });
});
