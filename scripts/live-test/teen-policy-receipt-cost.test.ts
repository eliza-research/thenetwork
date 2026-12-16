import { describe, expect, test } from "vitest";
import { DEFAULT_MODEL, DEFAULT_SURPLUS_BASE_URL } from "../../packages/core/src/llm.ts";
import { REVIEW_JUDGE_PROMPT_VERSION } from "../../packages/engine/src/reviewJudge.ts";
import { teenPolicyPromptSha256, verifiedTeenPolicyLiveReceipt } from "./teen-policy-receipt.ts";

const attempt = (app: string, n: number, costMicro: number) => ({
  app,
  model: DEFAULT_MODEL,
  providerEndpoint: DEFAULT_SURPLUS_BASE_URL,
  promptVersion: REVIEW_JUDGE_PROMPT_VERSION,
  systemPromptSha256: teenPolicyPromptSha256(),
  requestSha256: String(n).repeat(64),
  responseSha256: String(n + 2).repeat(64),
  status: 200,
  firstAttempt: true,
  costMicro,
  verdict: "approve",
  reason: "none",
  probes: 2,
  signedAssents: 2,
  reveals: 2,
});
const notes = (costMicro: number) => JSON.stringify({
  caseId: "LT-CORE-12",
  revision: "a".repeat(40),
  delivery: "recording",
  attempts: [attempt("friends", 1, costMicro), attempt("ntwrk", 2, costMicro)],
});

describe("teen policy receipt cost", () => {
  test("accepts a whole number of micro-dollars", () => {
    expect(verifiedTeenPolicyLiveReceipt(notes(123), "a".repeat(40))).toBeDefined();
  });

  test("refuses a fractional micro-dollar cost", () => {
    expect(verifiedTeenPolicyLiveReceipt(notes(0.5), "a".repeat(40))).toBeUndefined();
    expect(verifiedTeenPolicyLiveReceipt(notes(1e-9), "a".repeat(40))).toBeUndefined();
  });
});
