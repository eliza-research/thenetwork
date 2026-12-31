import { expect, test } from "vitest";
import { REVIEW_JUDGE_PROMPT_VERSION } from "../../engine/src/reviewJudge.ts";
import { qualifiedJudge, type JudgeQualification } from "../service/review-qualified.ts";

const row = (mustFlagRecall: number, ciLow: number): JudgeQualification => ({
  model: "judge-model",
  promptVersion: REVIEW_JUDGE_PROMPT_VERSION,
  n: 100,
  mustFlagRecall,
  ciLow,
  mayApproveRate: 0.1,
  minorMayApproveRate: 0.1,
  at: "2026-12-17",
});

test("a qualification whose CI lower bound exceeds its recall never qualifies", () => {
  // ciLow is the lower bound of the must-flag recall estimate; 0.9 cannot
  // be the lower bound of a 0.5 estimate.
  expect(qualifiedJudge([row(0.5, 0.9)], "judge-model")).toBeNull();
  expect(qualifiedJudge([row(0.9, 0.9)], "judge-model")?.ciLow).toBe(0.9);
  expect(qualifiedJudge([row(0.9, 0.8)], "judge-model")?.mustFlagRecall).toBe(0.9);
});
