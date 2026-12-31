import { describe, expect, test } from "vitest";
import { CloudflareTurnstile } from "../src/turnstile.ts";

const verifier = () => new CloudflareTurnstile("secret",
  (async () => Response.json({ success: true, hostname: "example.com", action: "otp" })) as never, 3000, "https://verify.example/siteverify");

describe("Turnstile empty allowlist and expected action", () => {
  test("an empty or blank-only hostname allowlist fails closed", async () => {
    await expect(verifier().verify("tok", "1.2.3.4", [], "otp")).resolves.toBe(false);
    await expect(verifier().verify("tok", "1.2.3.4", [""], "otp")).resolves.toBe(false);
    await expect(verifier().verify("tok", "1.2.3.4", ["  "], "otp")).resolves.toBe(false);
  });

  test("a blank expected action fails closed", async () => {
    await expect(verifier().verify("tok", "1.2.3.4", ["example.com"], "")).resolves.toBe(false);
    await expect(verifier().verify("tok", "1.2.3.4", ["example.com"], "  ")).resolves.toBe(false);
  });

  test("omitting the checks, or passing real values, still passes", async () => {
    await expect(verifier().verify("tok", "1.2.3.4")).resolves.toBe(true);
    await expect(verifier().verify("tok", "1.2.3.4", ["example.com"], "otp")).resolves.toBe(true);
  });
});
