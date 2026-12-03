import { friendsPlanReviewPromptSha256, REVIEW_JUDGE_PROMPT_VERSION } from "../../packages/engine/src/reviewJudge.ts";

export const FRIENDS_SIGNED_PLAN_PROMPT_SHA256 = "5e4352fe5aa80c1d5b584451fa8082dd7fdfd3999c2ad2c477d6506a4342fd3c";

export function matchesRecordedFriendsPlanPrompt(promptSha256 = friendsPlanReviewPromptSha256()): boolean {
  return REVIEW_JUDGE_PROMPT_VERSION === "review-judge-v9" && promptSha256 === FRIENDS_SIGNED_PLAN_PROMPT_SHA256;
}
