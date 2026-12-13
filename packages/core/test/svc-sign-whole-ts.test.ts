import { describe, expect, it } from "vitest";
import { svcSign, svcVerify } from "../src/svc/svc-auth.ts";
describe("svcSign timestamp", () => {
  it("a fractional signing time verifies", async () => {
    const secret = "s".repeat(40);
    const headers = await svcSign(secret, { method: "POST", path: "/x", id: "r1", body: "{}", nowS: 1700000000.5 });
    expect(headers["x-ntwrk-svc-ts"]).toBe("1700000000");
    const verified = await svcVerify(secret, { method: "POST", path: "/x", body: "{}", nowS: 1700000000,
      headers: { get: (name: string) => headers[name] ?? null } });
    expect(verified).toEqual({ ok: true, id: "r1" });
  });
  it("a non-finite signing time refuses", async () => {
    await expect(svcSign("s".repeat(40), { method: "POST", path: "/x", id: "r1", body: "{}", nowS: Number.NaN })).rejects.toThrow();
  });
});
