import { describe, expect, test } from "vitest";
import { bootConfigProblems, MODEL_PROVIDER_MISSING } from "../src/env.ts";

const KEY = "k".repeat(40);
const deployed = {
  PLATFORM_ENV: "staging",
  DATABASE_URL: "postgres://svc@db.invalid/test",
  PLATFORM_HASH_KEY: KEY,
  PLATFORM_SESSION_SECRET: `session-${KEY}`,
  PLATFORM_PROXY_SECRET: KEY,
  TURNSTILE_SECRET_KEY: "synthetic",
  OTP_PROVIDER: "twilio",
  TWILIO_ACCOUNT_SID: "synthetic",
  TWILIO_AUTH_TOKEN: "synthetic",
  TWILIO_VERIFY_SERVICE_SID: "synthetic",
};
const selfHosted = {
  JUDGE_PROVIDER: "self_hosted",
  RECOMMENDER_PROVIDER: "self_hosted",
  LLM_SELF_HOSTED_ALLOWLIST: "vllm.corp.example",
  SELF_HOSTED_LLM_BASE_URL: "https://vllm.corp.example/v1",
  SELF_HOSTED_LLM_API_KEY: "sh-token",
};

describe("deployed boot model-provider check", () => {
  test("a self-hosted judge key alone does not satisfy the frontier minor-safety judge", () => {
    // frontierJudgeLLM is frontier-locked: with JUDGE_PROVIDER=self_hosted it falls back to
    // Surplus/OpenAI, so a deployed start with only a self-hosted key has no frontier judge.
    expect(bootConfigProblems({ ...deployed, ...selfHosted })).toContain(MODEL_PROVIDER_MISSING);
  });

  test("self-hosted judge plus a frontier key boots clean", () => {
    expect(bootConfigProblems({ ...deployed, ...selfHosted, SURPLUS_API_KEY: "synthetic-surplus-key" })).toEqual([]);
  });
});
