import { afterEach, describe, expect, it, vi } from "vitest";
import { stepCall } from "../src/api/stepPages.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("stepCall retry-after", () => {
  it("reads an HTTP-date retry-after as the wait until that date", async () => {
    const at = new Date(Date.now() + 90_000).toUTCString();
    vi.stubGlobal("fetch", async () =>
      new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "retry-after": at } }));
    const result = await stepCall("/api/me/phone/start", { method: "POST", json: {} });
    expect(result.reached).toBe(true);
    if (result.reached) {
      expect(result.retryAfterSeconds).toBeGreaterThanOrEqual(88);
      expect(result.retryAfterSeconds).toBeLessThanOrEqual(90);
    }
  });

  it("keeps reading a delta-seconds retry-after, and ignores garbage", async () => {
    vi.stubGlobal("fetch", async () =>
      new Response("{}", { status: 429, headers: { "retry-after": "45" } }));
    const delta = await stepCall("/api/me/phone/start", { method: "POST", json: {} });
    expect(delta.reached && delta.retryAfterSeconds).toBe(45);
    vi.stubGlobal("fetch", async () =>
      new Response("{}", { status: 429, headers: { "retry-after": "soon" } }));
    const garbage = await stepCall("/api/me/phone/start", { method: "POST", json: {} });
    expect(garbage.reached && garbage.retryAfterSeconds).toBeUndefined();
  });
});
