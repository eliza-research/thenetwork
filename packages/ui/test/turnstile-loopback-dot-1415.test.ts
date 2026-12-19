import { describe, expect, test } from "vitest";
import { turnstileScriptSrc } from "../src/api/turnstile.ts";

const docWith = (hostname: string, configured: string) => ({
  querySelector: () => ({ content: configured }),
  defaultView: { location: { hostname } },
}) as unknown as Document;

describe("turnstileScriptSrc", () => {
  test("a trailing-dot loopback page host loads the configured local script", () => {
    const local = "http://localhost:8787/turnstile/v0/api.js";
    expect(turnstileScriptSrc(docWith("localhost.", local))).toBe("http://localhost:8787/turnstile/v0/api.js?render=explicit");
    expect(turnstileScriptSrc(docWith("127.0.0.1.", local))).toBe("http://localhost:8787/turnstile/v0/api.js?render=explicit");
  });
  test("a non-loopback page host still gets the production script", () => {
    expect(turnstileScriptSrc(docWith("example.test", "http://localhost:8787/turnstile/v0/api.js")))
      .toBe("https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit");
  });
});
