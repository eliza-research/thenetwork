import { describe, expect, test } from "vitest";
import { stepCall } from "../src/api/stepPages.ts";

describe("ui-stepcall-retry-after-date", () => {
  test("ui-stepcall-retry-after-date", async () => {
    const when = new Date(Date.now() + 90_000).toUTCString();
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "retry-after": when } })) as never;
    const answer = await stepCall("/api/auth/otp/start", { method: "POST", json: {} });
    expect(answer.reached && answer.retryAfterSeconds).toBeGreaterThanOrEqual(88);
    expect(answer.reached && answer.retryAfterSeconds).toBeLessThanOrEqual(90);
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "retry-after": "45" } })) as never;
    await expect(stepCall("/api/auth/otp/start", { method: "POST", json: {} })).resolves.toMatchObject({ retryAfterSeconds: 45 });
  });
});
