import { describe, expect, it } from "vitest";
import { CloudflareTurnstile } from "./turnstile.ts";
const okFetch = (async () => new Response(JSON.stringify({ success: true }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
describe("CloudflareTurnstile timeout", () => {
  it("verifies with a NaN or negative timeout instead of always failing", async () => {
    await expect(new CloudflareTurnstile("secret", okFetch, Number.NaN).verify("tok", "1.2.3.4")).resolves.toBe(true);
    await expect(new CloudflareTurnstile("secret", okFetch, -5).verify("tok", "1.2.3.4")).resolves.toBe(true);
  });
});
