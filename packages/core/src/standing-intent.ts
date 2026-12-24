import { DAY } from "./clock.ts";
import { classifyStandingIntent, standingIntentSuppliesEvidence } from "./generated/standingIntent.ts";
import type { Intent } from "./types.ts";

type IntentTiming = Pick<Intent, "status" | "createdAt" | "horizonDays">;

export function standingIntentDeadline(intent: Pick<IntentTiming, "createdAt" | "horizonDays">): number {
  return intent.createdAt + intent.horizonDays * DAY;
}

export function standingIntentPhaseAt(intent: IntentTiming, now: number) {
  if (intent.status === "active" && intent.createdAt > now) return "IntentInactive";
  return classifyStandingIntent(intent.status, standingIntentDeadline(intent), now);
}

export function standingIntentLive(intent: IntentTiming, now: number): boolean {
  return standingIntentSuppliesEvidence(standingIntentPhaseAt(intent, now));
}
