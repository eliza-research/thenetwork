import { describe, expect, test } from "vitest";
import { CloudflareTurnstile } from "../src/turnstile.ts";

describe("plat-turnstile-action-case", () => {
  test("plat-turnstile-action-case", async () => {
    const fetchFn = async () => new Response(JSON.stringify({ success: true, action: "OTP" }), { status: 200 });
    const verifier = new CloudflareTurnstile("secret", fetchFn as never, 3000, "https://example.test/verify");
    expect(await verifier.verify("token", "1.2.3.4", undefined, "otp")).toBe(true);
    expect(await verifier.verify("token", "1.2.3.4", undefined, "login")).toBe(false);
  });
});
