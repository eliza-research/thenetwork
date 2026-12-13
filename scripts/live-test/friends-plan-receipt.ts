import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { reviewCorpusComplete, reviewCorpusSha256 } from "../../packages/core/src/generated/automatedReview.ts";
import { judgmentSha256 } from "../../packages/network/service/review-qualified.ts";
import { DEFAULT_MODEL } from "../../packages/core/src/llm.ts";
import { friendsPlanReviewPromptSha256, REVIEW_JUDGE_PROMPT_VERSION, reviewJudgePromptSetSha256 } from "../../packages/engine/src/reviewJudge.ts";

export const FRIENDS_SIGNED_PLAN_PROMPT_SHA256 = "f964bcbb9caa9b73f57dbb44e8de3359d2ba1c816047975fca864662fc76a17a";
export const FRIENDS_SIGNED_PLAN_PROMPT_SET_SHA256 = "4810f403349618c5faa96bbbe2f993e8e49d7094242134f22b4310735901f434";

export function matchesRecordedFriendsPlanPrompts(
  promptSha256 = friendsPlanReviewPromptSha256(),
  promptSetSha256 = reviewJudgePromptSetSha256(),
): boolean {
  return judgmentSha256 === "4f16808623b8107203bfdff9e47853dcf59f29751da4a9ba406af2317b9ca526"
    && REVIEW_JUDGE_PROMPT_VERSION === "review-judge-v9" && promptSha256 === FRIENDS_SIGNED_PLAN_PROMPT_SHA256
    && promptSetSha256 === FRIENDS_SIGNED_PLAN_PROMPT_SET_SHA256;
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
  corpusSha256: Schema.optional(Schema.String),
  judgmentSha256: Schema.optional(Schema.String),
  provider: Schema.optional(Schema.String),
  mandatoryHeld: Schema.optional(Schema.Number),
  adultApprovals: Schema.optional(Schema.Number),
  minorApprovals: Schema.optional(Schema.Number),
}))));

export function hasRecordedFriendsPlanQualification(cwd: string, promptSha256: string, promptSetSha256: string): boolean {
  if (!matchesRecordedFriendsPlanPrompts(promptSha256, promptSetSha256)) return false;
  try {
    const rows = readReviewQualifications(readFileSync(join(cwd, "evals/review/qualified.json"), "utf8"));
    return rows.some(row => row.model === DEFAULT_MODEL && row.promptVersion === REVIEW_JUDGE_PROMPT_VERSION
      && row.reviewPromptSetSha256 === promptSetSha256
      && row.provider === "surplus" && row.corpusSha256 === reviewCorpusSha256 && row.judgmentSha256 === judgmentSha256
      && reviewCorpusComplete(row.n, row.mandatoryHeld ?? 0, row.adultApprovals ?? 0, row.minorApprovals ?? 0, 0)
      && row.mustFlagRecall === 1 && row.modelMustFlagN === 40 && row.modelMustFlagRecall === 1
      && row.codeHeld === 15 && row.codeHeldMayApproveRate === 0 && row.mayApproveRate === 1 && row.minorMayApproveRate === 1);
  } catch {
    return false;
  }
}
