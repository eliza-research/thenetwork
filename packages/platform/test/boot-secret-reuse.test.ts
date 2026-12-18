import { describe, expect, test } from "vitest";
import { bootConfigProblems } from "../src/env.ts";

const BASE = {
  PLATFORM_ENV: "staging",
  DATABASE_URL: "postgres://svc@db.invalid/test",
  PLATFORM_HASH_KEY: "h".repeat(40),
  PLATFORM_SESSION_SECRET: "p".repeat(40),
  PLATFORM_PROXY_SECRET: "s".repeat(40),
  TURNSTILE_SECRET_KEY: "synthetic",
  SURPLUS_API_KEY: "synthetic",
  OTP_PROVIDER: "twilio",
  TWILIO_ACCOUNT_SID: "synthetic",
  TWILIO_AUTH_TOKEN: "synthetic",
  TWILIO_VERIFY_SERVICE_SID: "synthetic",
};

describe("bootConfigProblems secret reuse", () => {
  test("the session secret may not double as the proxy secret", () => {
    expect(bootConfigProblems({ ...BASE, PLATFORM_SESSION_SECRET: BASE.PLATFORM_PROXY_SECRET })).toEqual([
      "a PLATFORM_SESSION_SECRET that differs from PLATFORM_PROXY_SECRET",
    ]);
  });

  test("distinct secrets boot, and the hash-key reuse keeps its refusal", () => {
    expect(bootConfigProblems(BASE)).toEqual([]);
    expect(bootConfigProblems({ ...BASE, PLATFORM_SESSION_SECRET: BASE.PLATFORM_HASH_KEY })).toEqual([
      "a PLATFORM_SESSION_SECRET that differs from PLATFORM_HASH_KEY",
    ]);
  });
});
