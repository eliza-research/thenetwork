import { describe, expect, test } from "vitest";
import { CloudflareTurnstile } from "../src/turnstile.ts";

describe("plat-turnstile-blank-hostname", () => {
  test("plat-turnstile-blank-hostname", async () => {
    const fetchFn = async () => new Response(JSON.stringify({ success: true, hostname: " " }), { status: 200, headers: { "content-type": "application/json" } });
    const verifier = new CloudflareTurnstile("secret", fetchFn as never, 3000, "https://example.test/verify");
    expect(await verifier.verify("token", "203.0.113.7", [""])).toBe(false);
    const okFetch = async () => new Response(JSON.stringify({ success: true, hostname: "slop.date" }), { status: 200, headers: { "content-type": "application/json" } });
    expect(await new CloudflareTurnstile("secret", okFetch as never, 3000, "https://example.test/verify").verify("token", "203.0.113.7", ["slop.date"])).toBe(true);
  });
});
