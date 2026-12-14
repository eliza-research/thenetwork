import { describe, expect, test } from "vitest";
import { CloudflareTurnstile } from "../src/turnstile.ts";

describe("platform-turnstile-hostname-dots", () => {
  test("platform-turnstile-hostname-dots", () => {
    const fetchFn = async () => new Response(JSON.stringify({ success: true, hostname: "slop.date.." }), { status: 200 });
    const v = new CloudflareTurnstile("secret", fetchFn as never, 1000, "https://example.com/verify");
    expect(await v.verify("token", "1.2.3.4", ["slop.date"])).toBe(true);
  });
});
