import { describe, expect, test } from "vitest";
import { CloudflareTurnstile } from "../src/turnstile.ts";

describe("plat-turnstile-blank-secret-timeout", () => {
  test("plat-turnstile-blank-secret-timeout", async () => {
    expect(() => new CloudflareTurnstile("  ")).toThrow(); const verifier = new CloudflareTurnstile("secret", (async () => new Response(JSON.stringify({ success: true }))) as never, Number.NaN); await expect(verifier.verify("token", "203.0.113.7")).resolves.toBe(true);
    const verifier2 = new CloudflareTurnstile("secret", (async () => new Response(JSON.stringify({ success: false }))) as never); await expect(verifier2.verify("token", "203.0.113.7")).resolves.toBe(false);
  });
});
