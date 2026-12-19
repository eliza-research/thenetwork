import { describe, expect, test } from "vitest";
import { CloudflareTurnstile, DevTurnstileBypass, turnstileFromEnv } from "../src/turnstile.ts";
describe("Turnstile secret whitespace", () => {
  test("a secret pasted with surrounding whitespace is sent trimmed", async () => {
    let sentSecret: string | null = null;
    const verifier = new CloudflareTurnstile("  test-secret\n", async (_url, init) => {
      sentSecret = new URLSearchParams(String(init?.body)).get("secret");
      return new Response(JSON.stringify({ success: true }), { headers: { "content-type": "application/json" } });
    });
    expect(await verifier.verify("token", "127.0.0.1")).toBe(true);
    expect(sentSecret).toBe("test-secret");
  });
  test("a whitespace-only secret counts as unset, not as a verifier that always fails", () => {
    expect(turnstileFromEnv({ PLATFORM_ENV: "dev", TURNSTILE_SECRET_KEY: "  \n" })).toBeInstanceOf(DevTurnstileBypass);
    expect(() => turnstileFromEnv({ PLATFORM_ENV: "production", TURNSTILE_SECRET_KEY: "  \n" })).toThrow(/refused/);
  });
});
