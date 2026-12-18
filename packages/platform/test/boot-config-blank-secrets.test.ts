import { describe, expect, test } from "vitest";
import { bootConfigProblems, type Env } from "../src/env.ts";

const deployed = (extra: Env = {}): Env => ({
  PLATFORM_ENV: "production",
  TURNSTILE_SECRET_KEY: "turnstile-secret",
  NETWORK_DATABASE_URL: "postgres://db.example/network",
  PLATFORM_PROXY_SECRET: "p".repeat(40),
  PLATFORM_HASH_KEY: "h".repeat(40),
  PLATFORM_SESSION_SECRET: "s".repeat(40),
  SURPLUS_API_KEY: "surplus-key",
  OTP_PROVIDER: "twilio",
  TWILIO_ACCOUNT_SID: "ACfake",
  TWILIO_AUTH_TOKEN: "fake",
  TWILIO_VERIFY_SERVICE_SID: "VAfake",
  ...extra,
});

describe("bootConfigProblems with whitespace-only values", () => {
  test("a fully configured deployed env has no problems", () => {
    expect(bootConfigProblems(deployed())).toEqual([]);
  });

  test("spaces are not a session secret, however many there are", () => {
    const problems = bootConfigProblems(deployed({ PLATFORM_SESSION_SECRET: " ".repeat(40) }));
    expect(problems).toContain("PLATFORM_SESSION_SECRET");
  });

  test("spaces are not a proxy secret, hash key, Turnstile key or database URL", () => {
    const problems = bootConfigProblems(deployed({
      PLATFORM_PROXY_SECRET: " ".repeat(40),
      PLATFORM_HASH_KEY: "\t".repeat(40),
      TURNSTILE_SECRET_KEY: "   ",
      NETWORK_DATABASE_URL: "   ",
    }));
    expect(problems).toContain("PLATFORM_PROXY_SECRET");
    expect(problems).toContain("PLATFORM_HASH_KEY");
    expect(problems).toContain("TURNSTILE_SECRET_KEY");
    expect(problems).toContain("NETWORK_DATABASE_URL or DATABASE_URL");
  });
});
