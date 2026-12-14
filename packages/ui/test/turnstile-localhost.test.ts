import { describe, expect, it } from "vitest";
import { turnstileScriptSrc } from "../src/api/turnstile.ts";

const doc = (pageHost: string, configured: string) => ({
  querySelector: () => ({ content: configured }),
  defaultView: { location: { hostname: pageHost } },
}) as never;

describe("turnstileScriptSrc loopback hosts", () => {
  it("accepts a localhost subdomain page and script host", () => {
    expect(turnstileScriptSrc(doc("app.localhost", "http://mock.localhost:8790/turnstile/v0/api.js")))
      .toBe("http://mock.localhost:8790/turnstile/v0/api.js?render=explicit");
  });
  it("accepts trailing-dot localhost spellings", () => {
    expect(turnstileScriptSrc(doc("localhost.", "http://localhost.:8790/turnstile/v0/api.js")))
      .toBe("http://localhost.:8790/turnstile/v0/api.js?render=explicit");
  });
  it("still refuses a lookalike host", () => {
    expect(turnstileScriptSrc(doc("app.localhost", "http://localhost.evil.test/turnstile/v0/api.js")))
      .toBe("https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit");
    expect(turnstileScriptSrc(doc("evil.test", "http://localhost:8790/turnstile/v0/api.js")))
      .toBe("https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit");
  });
});
