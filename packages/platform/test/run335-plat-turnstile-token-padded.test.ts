import { describe, expect, test } from "vitest";
import { CloudflareTurnstile } from "../src/turnstile.ts";

describe("plat-turnstile-token-padded", () => {
  test("plat-turnstile-token-padded", async () => {
    let sent = ""; const fetchFn = (async (_url: string, init: { body: URLSearchParams }) => { sent = init.body.get("response") ?? ""; return Response.json({ success: true }); }) as never;
    const verifier = new CloudflareTurnstile("secret", fetchFn, 3000, "https://example.test/verify");
    expect(await verifier.verify("  abc123  ", "1.2.3.4")).toBe(true); expect(sent).toBe("abc123"); expect(await verifier.verify("   ", "1.2.3.4")).toBe(false);
  });
});
