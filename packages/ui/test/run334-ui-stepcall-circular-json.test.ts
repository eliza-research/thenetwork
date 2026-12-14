import { describe, expect, test } from "vitest";
import { stepCall } from "../src/api/stepPages.ts";

describe("ui-stepcall-circular-json", () => {
  test("ui-stepcall-circular-json", async () => {
    const json: Record<string, unknown> = {}; json.self = json; expect(await stepCall("/api/me", { method: "POST", json })).toEqual({ reached: false });
    (globalThis as { fetch?: unknown }).fetch = async () => ({ status: 200, headers: { get: () => null }, json: async () => ({ ok: true }) }); const out = await stepCall("/api/me", { method: "POST", json: { ok: true } }); expect(out.reached).toBe(true);
  });
});
