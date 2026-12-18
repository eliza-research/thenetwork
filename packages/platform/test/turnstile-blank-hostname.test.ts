import { describe, expect, test } from "vitest";
import { CloudflareTurnstile } from "../src/turnstile.ts";

const verifier = (hostname: string) => new CloudflareTurnstile("secret",
  (async () => Response.json({ success: true, hostname, action: "otp" })) as never, 3000, "https://verify.example/siteverify");

describe("Turnstile blank hostname", () => {
  test("a blank answer hostname does not match a blank allowlist entry", async () => {
    await expect(verifier("").verify("tok", "1.2.3.4", [""], "otp")).resolves.toBe(false);
    await expect(verifier(" ").verify("tok", "1.2.3.4", ["  "], "otp")).resolves.toBe(false);
    await expect(verifier("").verify("tok", "1.2.3.4", ["example.com"], "otp")).resolves.toBe(false);
  });
  test("a real allowlisted host still passes, blank entries alongside it are ignored", async () => {
    await expect(verifier("example.com").verify("tok", "1.2.3.4", ["", "Example.COM."], "otp")).resolves.toBe(true);
  });
});
