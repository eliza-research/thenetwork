import { describe, expect, test } from "vitest";
import { CloudflareTurnstile } from "../src/turnstile.ts";

describe("platform-turnstile-hostname-port", () => {
  test("platform-turnstile-hostname-port", () => {
    const fetchFn = (async () => new Response(JSON.stringify({ success: true, hostname: "slop.date:443" }), { status: 200 })) as never;
    const t = new CloudflareTurnstile("secret", fetchFn);
    await expect(t.verify("token", "203.0.113.7", ["slop.date"])).resolves.toBe(true);
  });
});
