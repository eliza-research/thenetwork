import { describe, expect, it } from "vitest";
import { turnstileScriptSrc } from "../src/api/turnstile.ts";

const doc = (pageHost: string, scriptUrl: string) => ({
  querySelector: () => ({ content: scriptUrl }),
  defaultView: { location: { hostname: pageHost } },
}) as unknown as Document;

describe("turnstile dev script loopback hosts", () => {
  it("a dev page on a .localhost name or another 127/8 address keeps the local script", () => {
    expect(turnstileScriptSrc(doc("app.localhost", "http://app.localhost:4444/turnstile/v0/api.js")))
      .toBe("http://app.localhost:4444/turnstile/v0/api.js?render=explicit");
    expect(turnstileScriptSrc(doc("localhost.", "http://localhost.:4444/turnstile/v0/api.js")))
      .toBe("http://localhost.:4444/turnstile/v0/api.js?render=explicit");
    expect(turnstileScriptSrc(doc("127.0.0.2", "http://127.0.0.2:4444/turnstile/v0/api.js")))
      .toBe("http://127.0.0.2:4444/turnstile/v0/api.js?render=explicit");
  });

  it("a non-loopback page or script still falls back to the Cloudflare origin", () => {
    const prod = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    expect(turnstileScriptSrc(doc("example.com", "http://localhost:4444/turnstile/v0/api.js"))).toBe(prod);
    expect(turnstileScriptSrc(doc("localhost", "http://localhost.example.com:4444/turnstile/v0/api.js"))).toBe(prod);
    expect(turnstileScriptSrc(doc("localhost", "http://128.0.0.1:4444/turnstile/v0/api.js"))).toBe(prod);
  });
});
