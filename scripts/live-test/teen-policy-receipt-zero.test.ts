import { describe, expect, test } from "vitest";
import { DEFAULT_MODEL, DEFAULT_SURPLUS_BASE_URL } from "../../packages/core/src/llm.ts";
import { REVIEW_JUDGE_PROMPT_VERSION } from "../../packages/engine/src/reviewJudge.ts";
import { teenPolicyPromptSha256, verifiedTeenPolicyLiveReceipt } from "./teen-policy-receipt.ts";

const attempt = (app: string, requestSha256: string, responseSha256: string) => ({
  app, model: DEFAULT_MODEL, providerEndpoint: DEFAULT_SURPLUS_BASE_URL,
  promptVersion: REVIEW_JUDGE_PROMPT_VERSION, systemPromptSha256: teenPolicyPromptSha256(),
  requestSha256, responseSha256, status: 200, firstAttempt: true, costMicro: 1,
  verdict: "approve", reason: "none", probes: 2, signedAssents: 2, reveals: 2,
});
const revision = "cebba".repeat(8);
const receipt = {
  caseId: "LT-CORE-12", revision, delivery: "recording",
  attempts: [attempt("friends", "ab".repeat(32), "cd".repeat(32)), attempt("ntwrk", "ef".repeat(32), "12".repeat(32))],
};

describe("teen policy receipt hashes", () => {
  test("an all-zero placeholder hash or revision is not a teen policy receipt", () => {
    expect(verifiedTeenPolicyLiveReceipt(JSON.stringify(receipt), revision)).toBe(JSON.stringify(receipt));
    const zeroRequest = { ...receipt, attempts: [attempt("friends", "0".repeat(64), "cd".repeat(32)), receipt.attempts[1]] };
    expect(verifiedTeenPolicyLiveReceipt(JSON.stringify(zeroRequest), revision)).toBeUndefined();
    const zeroResponse = { ...receipt, attempts: [receipt.attempts[0], attempt("ntwrk", "ef".repeat(32), "0".repeat(64))] };
    expect(verifiedTeenPolicyLiveReceipt(JSON.stringify(zeroResponse), revision)).toBeUndefined();
    expect(verifiedTeenPolicyLiveReceipt(JSON.stringify({ ...receipt, revision: "0".repeat(40) }), "0".repeat(40))).toBeUndefined();
  });
});
