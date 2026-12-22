import { expect, test } from "vitest";
import { bootConfigProblems } from "../src/env.ts";

const DEPLOYED = {
  PLATFORM_ENV: "staging",
  DATABASE_URL: "postgres://svc@db.invalid/x",
  PLATFORM_HASH_KEY: "h".repeat(40),
  PLATFORM_PROXY_SECRET: "s".repeat(40),
  PLATFORM_SESSION_SECRET: "e".repeat(40),
  TURNSTILE_SECRET_KEY: "fake",
  OTP_PROVIDER: "twilio",
  TWILIO_ACCOUNT_SID: "ACfake",
  TWILIO_AUTH_TOKEN: "fake",
  TWILIO_VERIFY_SERVICE_SID: "VAfake",
  SURPLUS_API_KEY: "synthetic-surplus-key",
};

test("whitespace-only or whitespace-padded boot secrets are refused, not counted by length", () => {
  const blank = " ".repeat(40);
  expect(bootConfigProblems(DEPLOYED)).toEqual([]);
  expect(bootConfigProblems({ ...DEPLOYED, PLATFORM_SESSION_SECRET: blank }).join(" ")).toMatch(/PLATFORM_SESSION_SECRET/);
  expect(bootConfigProblems({ ...DEPLOYED, PLATFORM_HASH_KEY: blank }).join(" ")).toMatch(/PLATFORM_HASH_KEY/);
  expect(bootConfigProblems({ ...DEPLOYED, PLATFORM_PROXY_SECRET: blank }).join(" ")).toMatch(/PLATFORM_PROXY_SECRET/);
  expect(bootConfigProblems({ ...DEPLOYED, PLATFORM_SESSION_SECRET: `short${" ".repeat(40)}` }).join(" ")).toMatch(/PLATFORM_SESSION_SECRET/);
  expect(bootConfigProblems({ ...DEPLOYED, TURNSTILE_SECRET_KEY: blank }).join(" ")).toMatch(/TURNSTILE_SECRET_KEY/);
});
