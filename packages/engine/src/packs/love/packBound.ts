import { TAG_DELTA_CAP_BY_LANE } from "@thenetwork/core";
import {
  type LoveGoal, loveInterestFactor, loveSlotsFactor, lovePackClassCap as classCapOf, lovePackClassOf, lovePackClassUnstatedMost, lovePackPairBound, lovePackScale,
} from "../../../../core/src/generated/lovePackValue.ts";
import type { LovePackOptions } from "./options.ts";
import type { LoveProfile } from "./profile.ts";
import { loveDistanceDecayPermille, lovePackAnswersOf, lovePackCheapOf, lovePackSeekerOf, slotGradientPermille } from "./score.ts";

const GOALS: readonly LoveGoal[] = ["LoveGoalCasual", "LoveGoalLongTerm", "LoveGoalUnsure", "LoveGoalUnstated"];
const UNSTATED_COUNTS = lovePackClassUnstatedMost + 1;
const DATE_CLASS_STRIDE = GOALS.length * UNSTATED_COUNTS;
const LOVE_TAG_BONUS_CAP = TAG_DELTA_CAP_BY_LANE.Love;

export function lovePackBound(a: LoveProfile, b: LoveProfile, o: LovePackOptions): number {
  const upper = lovePackPairBound(lovePackSeekerOf(a, o), lovePackAnswersOf(b), lovePackCheapOf(a, b, o));
  // Apply the same nonnegative, monotone discounts as the checked value.
  const base = Math.floor(upper * slotGradientPermille(a, b) * loveDistanceDecayPermille(a, b, o) / (lovePackScale * lovePackScale));
  if (!a.structuredTags?.length || !b.structuredTags?.length) return base;
  return Math.min(lovePackScale, base + LOVE_TAG_BONUS_CAP);
}

export function lovePackClassKey(b: LoveProfile): number {
  const c = lovePackClassOf(lovePackAnswersOf(b));
  const baseKey = GOALS.indexOf(c.goal) * UNSTATED_COUNTS + c.unstated;
  return b.structuredTags && b.structuredTags.length > 0 ? baseKey + DATE_CLASS_STRIDE : baseKey;
}

export function lovePackClassCap(a: LoveProfile, classKey: number, untouched: boolean, o: LovePackOptions): number {
  if (!Number.isInteger(classKey) || classKey < 0 || classKey >= DATE_CLASS_STRIDE * 2) {
    throw new RangeError(`not a Date pack class key: ${classKey}`);
  }
  const partnerHasTags = classKey >= DATE_CLASS_STRIDE;
  const baseKey = partnerHasTags ? classKey - DATE_CLASS_STRIDE : classKey;
  const goal = GOALS[Math.floor(baseKey / UNSTATED_COUNTS)];
  if (goal === undefined) throw new RangeError(`not a Date pack class key: ${classKey}`);
  const baseCap = classCapOf(lovePackSeekerOf(a, o), { goal, unstated: baseKey % UNSTATED_COUNTS }, untouched);
  if (!partnerHasTags || !a.structuredTags?.length) return baseCap;
  return Math.min(lovePackScale, baseCap + LOVE_TAG_BONUS_CAP);
}

// Without preference boosts or a structured tag bonus, all other factors
// are at most one. The interest factor saturates at two shared interests.
export function loveAffinityCaps(p: LoveProfile, o: LovePackOptions): readonly number[] | undefined {
  const seeker = lovePackSeekerOf(p, o);
  if (p.structuredTags?.length || seeker.statesBodyPrefs || seeker.statesType
    || seeker.tasteCeiling > lovePackScale || seeker.bodyLearnedCeiling > lovePackScale) return undefined;
  const slots = loveSlotsFactor(seeker.statesFreeSlots, "LoveSlotsShared");
  return [0, 1, 2].map(n => Math.ceil(loveInterestFactor(n) * slots / lovePackScale));
}
