import { describe, expect, test } from "vitest";
import { CloudflareTurnstile } from "../src/turnstile.ts";

describe("plat-turnstile-blank-token", () => {
  test("plat-turnstile-blank-token", async () => {
    let calls = 0; const verifier = new CloudflareTurnstile("secret", async () => { calls++; return new Response(JSON.stringify({ success: true }), { status: 200 }); }); expect(await verifier.verify("   ", "203.0.113.1")).toBe(false); expect(calls).toBe(0);
    const verifier2 = new CloudflareTurnstile("secret", async () => new Response(JSON.stringify({ success: true }), { status: 200 })); expect(await verifier2.verify(" token ", "203.0.113.1")).toBe(true);
  });
});
