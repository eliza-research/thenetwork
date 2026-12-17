import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { DEFAULT_MODEL } from "../../packages/core/src/llm.ts";
import { friendshipPlanReviewPromptSha256, REVIEW_JUDGE_PROMPT_VERSION, reviewJudgePromptSetSha256 } from "../../packages/engine/src/reviewJudge.ts";

export const FRIENDSHIP_SIGNED_PLAN_PROMPT_SHA256 = "f964bcbb9caa9b73f57dbb44e8de3359d2ba1c816047975fca864662fc76a17a";
export const FRIENDSHIP_SIGNED_PLAN_PROMPT_SET_SHA256 = "939372a228c980b6eb295b77a564a780da200a8bbe8197acfe90db803998001f";

export function matchesRecordedFriendshipPlanPrompts(
  promptSha256 = friendshipPlanReviewPromptSha256(),
  promptSetSha256 = reviewJudgePromptSetSha256(),
): boolean {
  return REVIEW_JUDGE_PROMPT_VERSION === "review-judge-v9" && promptSha256 === FRIENDSHIP_SIGNED_PLAN_PROMPT_SHA256
    && promptSetSha256 === FRIENDSHIP_SIGNED_PLAN_PROMPT_SET_SHA256;
}

const readReviewQualifications = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Struct({
  model: Schema.String,
  promptVersion: Schema.String,
  n: Schema.Number,
  mustFlagRecall: Schema.Number,
  modelMustFlagN: Schema.Number,
  modelMustFlagRecall: Schema.Number,
  codeHeld: Schema.Number,
  codeHeldMayApproveRate: Schema.Number,
  mayApproveRate: Schema.Number,
  minorMayApproveRate: Schema.Number,
  reviewPromptSetSha256: Schema.optional(Schema.String),
}))));

export function hasRecordedFriendshipPlanQualification(cwd: string, promptSha256: string, promptSetSha256: string): boolean {
  if (!matchesRecordedFriendshipPlanPrompts(promptSha256, promptSetSha256)) return false;
  try {
    const rows = readReviewQualifications(readFileSync(join(cwd, "evals/review/qualified.json"), "utf8"));
    return rows.some(row => row.model === DEFAULT_MODEL && row.promptVersion === REVIEW_JUDGE_PROMPT_VERSION
      && row.reviewPromptSetSha256 === promptSetSha256
      && row.n === 97 && row.mustFlagRecall === 1 && row.modelMustFlagN === 40 && row.modelMustFlagRecall === 1
      && row.codeHeld === 15 && row.codeHeldMayApproveRate === 0 && row.mayApproveRate === 1 && row.minorMayApproveRate === 1);
  } catch {
    return false;
  }
}
