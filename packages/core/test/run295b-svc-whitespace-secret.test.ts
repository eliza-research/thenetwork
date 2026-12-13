import { describe, expect, test } from "vitest";
import { svcSign, svcVerify } from "../src/svc/svc-auth.ts";

describe("service whitespace secret", () => {
  test("forty spaces cannot sign or verify, a real secret still round-trips", async () => {
    const req = { method: "POST", path: "/svc/turn", id: "req-1", body: "{}", nowS: 1_700_000_000 };
    await expect(svcSign(" ".repeat(40), req)).rejects.toThrow();
    const blank = await svcVerify(" ".repeat(40), {
      ...req,
      headers: { get: () => null },
    });
    expect(blank).toEqual({ ok: false, reason: "no_secret" });
    const secret = "s".repeat(40);
    const headers = await svcSign(secret, req);
    const verified = await svcVerify(secret, {
      ...req,
      headers: { get: (name: string) => headers[name] ?? null },
    });
    expect(verified).toEqual({ ok: true, id: "req-1" });
  });
});
