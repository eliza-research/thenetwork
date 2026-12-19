import { DAY } from "./clock.ts";
import { classifyStandingIntent, standingIntentSuppliesEvidence } from "./generated/standingIntent.ts";
import type { Intent } from "./types.ts";

type IntentTiming = Pick<Intent, "status" | "createdAt" | "horizonDays">;

export function standingIntentDeadline(intent: Pick<IntentTiming, "createdAt" | "horizonDays">): number {
  // A corrupt horizon (Infinity, or a product that overflows) would otherwise
  // make the deadline Infinity and keep an active intent live forever.
  const deadline = intent.createdAt + intent.horizonDays * DAY;
  return Number.isFinite(deadline) ? deadline : Number.NaN;
}

export function standingIntentPhaseAt(intent: IntentTiming, now: number) {
  return classifyStandingIntent(intent.status, standingIntentDeadline(intent), now);
}

export function standingIntentLive(intent: IntentTiming, now: number): boolean {
  return standingIntentSuppliesEvidence(standingIntentPhaseAt(intent, now));
}
