import { describe, expect, test } from "vitest";
import { CloudflareTurnstile } from "../src/turnstile.ts";

describe("plat-turnstile-blank-action", () => {
  test("plat-turnstile-blank-action", async () => {
    const verifier = new CloudflareTurnstile("secret", (async () => Response.json({ success: true, hostname: "example.com", action: "otp" })) as never, 3000, "https://verify.example/siteverify"); await expect(verifier.verify("tok", "1.2.3.4", ["example.com"], "")).resolves.toBe(false);
    await expect(verifier.verify("tok", "1.2.3.4", ["example.com"], "otp")).resolves.toBe(true);
  });
});
