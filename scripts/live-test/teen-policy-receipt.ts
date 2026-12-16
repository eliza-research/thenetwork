import { createHash } from "node:crypto";
import { Option, Schema } from "effect";
import { DEFAULT_MODEL, DEFAULT_SURPLUS_BASE_URL } from "../../packages/core/src/llm.ts";
import { REVIEW_JUDGE_PROMPT_VERSION, strictMinorReviewSystemText } from "../../packages/engine/src/reviewJudge.ts";

const sha256Text = (text: string): string => createHash("sha256").update(text).digest("hex");
export const teenPolicyPromptSha256 = (): string => sha256Text(strictMinorReviewSystemText());

const Sha256 = Schema.String.check(Schema.isPattern(/^(?!0{64}$)[0-9a-f]{64}$/));
const Revision = Schema.String.check(Schema.isPattern(/^(?!0{40}$)[0-9a-f]{40}$/));
export const TeenPolicyAttempt = Schema.Struct({
  app: Schema.Literals(["friends", "ntwrk"]),
  model: Schema.Literal(DEFAULT_MODEL),
  providerEndpoint: Schema.String,
  promptVersion: Schema.Literal(REVIEW_JUDGE_PROMPT_VERSION),
  systemPromptSha256: Sha256,
  requestSha256: Sha256,
  responseSha256: Sha256,
  status: Schema.Literal(200),
  firstAttempt: Schema.Literal(true),
  costMicro: Schema.Number.check(Schema.isGreaterThan(0)),
  verdict: Schema.Literal("approve"),
  reason: Schema.Literal("none"),
  probes: Schema.Literal(2),
  signedAssents: Schema.Literal(2),
  reveals: Schema.Literal(2),
});
export type TeenPolicyAttempt = typeof TeenPolicyAttempt.Type;
const Receipt = Schema.fromJsonString(Schema.Struct({
  caseId: Schema.Literal("LT-CORE-12"),
  revision: Revision,
  delivery: Schema.Literal("recording"),
  attempts: Schema.Tuple([TeenPolicyAttempt, TeenPolicyAttempt]),
}));
const readReceipt = Schema.decodeUnknownOption(Receipt);

export function verifiedTeenPolicyLiveReceipt(notes: string, revision: string): string | undefined {
  const parsed = readReceipt(notes);
  if (Option.isNone(parsed)) return undefined;
  const receipt = parsed.value;
  const [one, two] = receipt.attempts;
  const systemHash = teenPolicyPromptSha256();
  if (receipt.revision !== revision || one.app === two.app || one.requestSha256 === two.requestSha256
    || one.responseSha256 === two.responseSha256 || !receipt.attempts.every(attempt =>
      attempt.providerEndpoint === DEFAULT_SURPLUS_BASE_URL && attempt.systemPromptSha256 === systemHash)) return undefined;
  return JSON.stringify(receipt);
}
