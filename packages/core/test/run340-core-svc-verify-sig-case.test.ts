import { describe, expect, test } from "vitest";
import { svcSign, svcVerify } from "../src/svc/svc-auth.ts";

describe("core-svc-verify-sig-case", () => {
  test("core-svc-verify-sig-case", async () => {
    const secret = "s".repeat(40); const headers = await svcSign(secret, { method: "POST", path: "/internal/turn", id: "req-1", body: "{}", nowS: 1000 }); const upper = { get: (n: string) => n.endsWith("sig") ? headers[n]!.toUpperCase() : headers[n] ?? null }; expect(await svcVerify(secret, { method: "POST", path: "/internal/turn", headers: upper, body: "{}", nowS: 1000 })).toEqual({ ok: true, id: "req-1" });
    const plain = { get: (n: string) => headers[n] ?? null }; expect((await svcVerify(secret, { method: "POST", path: "/internal/turn", headers: plain, body: "{}", nowS: 1000 })).ok).toBe(true);
  });
});
