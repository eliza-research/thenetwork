import { describe, expect, test } from "vitest";
import { svcSign } from "../src/svc/svc-auth.ts";

describe("core-svc-sign-fractional-ts", () => {
  test("core-svc-sign-fractional-ts", async () => {
    await expect(svcSign("x".repeat(64), { method: "POST", path: "/svc", id: "r1", body: "{}", nowS: 1.5 })).rejects.toThrow(/whole seconds/); await expect(svcSign("x".repeat(64), { method: "POST", path: "/svc", id: "r1", body: "{}", nowS: Number.NaN })).rejects.toThrow(/whole seconds/);
    const headers = await svcSign("x".repeat(64), { method: "POST", path: "/svc", id: "r1", body: "{}", nowS: 1_700_000_000 }); expect(headers["x-ntwrk-svc-ts"]).toBe("1700000000");
  });
});
