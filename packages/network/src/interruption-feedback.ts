import { sha256, stableStringify } from "@thenetwork/engine/src/hash.ts";
import { interruptionSampleBuckets } from "../../core/src/generated/interruptionFeedback.ts";

export interface InterruptionSurvey { opportunityId: string; answeredAt: number; sentAt?: number }
export const interruptionFeedbackPrefix = "interruption-feedback:";

function surveyHash(app: string, memberId: string, opportunityId: string): string {
  return sha256(stableStringify([app, memberId, opportunityId]));
}

export function interruptionSampleBucket(app: string, memberId: string, opportunityId: string): number {
  return Number.parseInt(surveyHash(app, memberId, opportunityId).slice(0, 8), 16) % interruptionSampleBuckets;
}

export function interruptionFeedbackCode(app: string, memberId: string, opportunityId: string): string {
  return [...surveyHash(app, memberId, opportunityId).slice(8, 24)].map(char => String.fromCharCode(97 + Number.parseInt(char, 16))).join("");
}

export function interruptionFeedbackKey(app: string, memberId: string, opportunityId: string): string {
  return `${interruptionFeedbackPrefix}${interruptionFeedbackCode(app, memberId, opportunityId)}:${memberId}`;
}

const POLITE_HEAD = /^(?:please|(?:thanks|thank you)(?: (?:so much|very much|a lot))?)(?:[.!?])?[, ]+/i;
const POLITE_TAIL = /[, ]+(?:please|(?:thanks|thank you)(?: (?:so much|very much|a lot))?)([.!?]?)$/i;

export function interruptionFeedbackAnswer(line: string): { worthwhile: boolean; app: string; code: string } | undefined {
  const body = line.trim().replace(/\s+/g, " ").replace(POLITE_HEAD, "").replace(POLITE_TAIL, "$1");
  const match = /^WORTH (YES|NO) ([a-z]+) ([a-p]{16})[.!]?$/i.exec(body);
  if (match) return { worthwhile: match[1]!.toLowerCase() === "yes", app: match[2]!.toLowerCase(), code: match[3]!.toLowerCase() };
}
