import { describe, expect, test } from "vitest";
import { signProxyHeaders, verifyProxyHeaders } from "../src/proxy.ts";

describe("verifyProxyHeaders with a non-finite clock", () => {
  test("a NaN now cannot verify a signed request, however old", async () => {
    const secret = "s".repeat(40);
    const facts = { method: "POST", path: "/api/auth/otp/start", host: "slop.date", ip: "203.0.113.5" };
    const signedAt = 1_700_000_000;
    const headers = await signProxyHeaders(secret, { ...facts, ts: signedAt });
    const req = () => new Request(`http://127.0.0.1:8790${facts.path}`, { method: facts.method, headers });

    expect(await verifyProxyHeaders(req(), secret, signedAt)).toEqual({ ip: facts.ip, host: facts.host });
    expect(await verifyProxyHeaders(req(), secret, Number.NaN)).toBeUndefined();
    expect(await verifyProxyHeaders(req(), secret, Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(await verifyProxyHeaders(req(), secret, Number.NEGATIVE_INFINITY)).toBeUndefined();
  });
});
