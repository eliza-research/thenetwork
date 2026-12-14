import { describe, expect, test } from "vitest";
import { turnstileScriptUrl } from "../sites.ts";

const env = (url: string) => ({ PLATFORM_ENV: "dev", TURNSTILE_SCRIPT_URL: url });

describe("turnstileScriptUrl loopback spellings", () => {
  test("trailing-dot localhost and the loopback range serve the local script", () => {
    expect(turnstileScriptUrl(env("http://localhost.:4900/turnstile/v0/api.js"))).toBe("http://localhost.:4900/turnstile/v0/api.js");
    expect(turnstileScriptUrl(env("http://127.0.0.2:4900/turnstile/v0/api.js"))).toBe("http://127.0.0.2:4900/turnstile/v0/api.js");
  });

  test("canonical loopback stays and public hosts stay refused", () => {
    expect(turnstileScriptUrl(env("http://127.0.0.1:4900/turnstile/v0/api.js"))).toBe("http://127.0.0.1:4900/turnstile/v0/api.js");
    expect(turnstileScriptUrl(env("http://localhost.evil.example:4900/turnstile/v0/api.js"))).toBe("");
    expect(turnstileScriptUrl(env("http://128.0.0.1:4900/turnstile/v0/api.js"))).toBe("");
    expect(turnstileScriptUrl(env("https://127.0.0.1:4900/turnstile/v0/api.js"))).toBe("");
  });
});
