import { describe, expect, test } from "vitest";
import { CloudflareTurnstile } from "../src/turnstile.ts";

const verifier = (hostname: string) => new CloudflareTurnstile("secret",
  (async () => Response.json({ success: true, hostname, action: "otp" })) as never, 3000, "https://verify.example/siteverify");

describe("Turnstile hostname allowlist", () => {
  test("allowlist casing and trailing dot do not reject a verified host", async () => {
    await expect(verifier("example.com").verify("tok", "1.2.3.4", ["Example.COM."], "otp")).resolves.toBe(true);
  });
  test("a different host still fails", async () => {
    await expect(verifier("evil.example").verify("tok", "1.2.3.4", ["Example.COM."], "otp")).resolves.toBe(false);
  });
  test("an oversized siteverify body fails closed instead of being buffered whole", async () => {
    const big = new CloudflareTurnstile("secret",
      (async () => Response.json({ success: true, hostname: "example.com", action: "otp", padding: "x".repeat(64 * 1024) })) as never,
      3000, "https://verify.example/siteverify");
    await expect(big.verify("tok", "1.2.3.4", ["example.com"], "otp")).resolves.toBe(false);
  });
});
