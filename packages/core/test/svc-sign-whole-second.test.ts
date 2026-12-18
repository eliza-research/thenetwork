import { describe, expect, test } from "vitest";
import { SVC_ID_HEADER, SVC_SIG_HEADER, SVC_TS_HEADER, svcSign, svcVerify } from "../src/svc/svc-auth.ts";

const secret = "s".repeat(32);
const req = { method: "POST", path: "/api/turn", id: "req-1", body: "{}" };

describe("svcSign timestamp", () => {
  test("a fractional nowS signs the whole second the verifier reads", async () => {
    const headers = await svcSign(secret, { ...req, nowS: 1_760_000_000.5 });
    expect(headers[SVC_TS_HEADER]).toBe("1760000000");
    const verified = await svcVerify(secret, {
      ...req,
      headers: { get: (name: string) => headers[name] ?? null },
      nowS: 1_760_000_000,
    });
    expect(verified).toEqual({ ok: true, id: "req-1" });
    expect(headers[SVC_ID_HEADER]).toBe("req-1");
    expect(headers[SVC_SIG_HEADER]).toMatch(/^[0-9a-f]{64}$/);
  });

  test("a non-finite nowS is refused instead of signing an unreadable timestamp", async () => {
    await expect(svcSign(secret, { ...req, nowS: Number.NaN })).rejects.toThrow(/finite/);
  });
});
