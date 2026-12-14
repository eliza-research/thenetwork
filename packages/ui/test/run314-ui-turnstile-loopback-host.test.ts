import { describe, expect, test } from "vitest";
import { turnstileScriptSrc } from "../src/api/turnstile.ts";

describe("ui-turnstile-loopback-host", () => {
  test("ui-turnstile-loopback-host", () => {
    const doc = (host: string) => ({ querySelector: () => ({ content: "http://127.0.0.2:4900/turnstile/v0/api.js" }), defaultView: { location: { hostname: host } } }) as never;
    expect(turnstileScriptSrc(doc("LOCALHOST."))).toBe("http://127.0.0.2:4900/turnstile/v0/api.js?render=explicit");
    expect(turnstileScriptSrc(doc("example.com"))).toContain("challenges.cloudflare.com");
  });
});
