import { describe, expect, test } from "vitest";
import { CloudflareTurnstile } from "../src/turnstile.ts";

describe("turnstile-unknown-ip-spelling", () => {
  test("turnstile-unknown-ip-spelling", () => {
    let sent: URLSearchParams | undefined;
    const fetchFn = (async (_url: string, init: { body: URLSearchParams }) => { sent = init.body; return new Response(JSON.stringify({ success: true }), { status: 200 }); }) as never;
    const verifier = new CloudflareTurnstile("secret", fetchFn);
    await expect(verifier.verify("token", " UNKNOWN ")).resolves.toBe(true);
    expect(sent?.get("remoteip")).toBeNull();
    await verifier.verify("token", "203.0.113.7");
    expect(sent?.get("remoteip")).toBe("203.0.113.7");
  });
});
