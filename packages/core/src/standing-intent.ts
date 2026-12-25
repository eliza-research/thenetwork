import { DAY } from "./clock.ts";
import { classifyStandingIntent, standingIntentSuppliesEvidence } from "./generated/standingIntent.ts";
import type { Intent } from "./types.ts";

type IntentTiming = Pick<Intent, "status" | "createdAt" | "horizonDays">;

export function standingIntentDeadline(intent: Pick<IntentTiming, "createdAt" | "horizonDays">): number {
  return intent.createdAt + intent.horizonDays * DAY;
}

export function standingIntentPhaseAt(intent: IntentTiming, now: number) {
  // An active intent cannot supply matching evidence before it was stated: a future
  // createdAt (clock skew, a replayed snapshot read at an earlier sim time) read as
  // IntentLive on every path that does not re-check createdAt itself.
  if (intent.status === "active" && now < intent.createdAt) return "IntentInactive" as const;
  return classifyStandingIntent(intent.status, standingIntentDeadline(intent), now);
}

export function standingIntentLive(intent: IntentTiming, now: number): boolean {
  return standingIntentSuppliesEvidence(standingIntentPhaseAt(intent, now));
}
