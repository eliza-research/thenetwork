import { TAG_DELTA_CAP_BY_LANE } from "@thenetwork/core";
import {
  type DateGoal, datePackClassCap as classCapOf, datePackClassOf, datePackClassUnstatedMost, datePackPairBound, datePackScale,
} from "../../../../core/src/generated/datePackValue.ts";
import type { SlopPackOptions } from "./options.ts";
import type { SlopProfile } from "./profile.ts";
import { datePackAnswersOf, datePackCheapOf, datePackSeekerOf } from "./score.ts";

const GOALS: readonly DateGoal[] = ["DateGoalCasual", "DateGoalLongTerm", "DateGoalUnsure", "DateGoalUnstated"];
const UNSTATED_COUNTS = datePackClassUnstatedMost + 1;
const DATE_CLASS_STRIDE = GOALS.length * UNSTATED_COUNTS;
const DATE_TAG_BONUS_CAP = TAG_DELTA_CAP_BY_LANE.Date;

export function datePackBound(a: SlopProfile, b: SlopProfile, o: SlopPackOptions): number {
  const base = datePackPairBound(datePackSeekerOf(a, o), datePackAnswersOf(b), datePackCheapOf(a, b, o));
  if (!a.structuredTags?.length || !b.structuredTags?.length) return base;
  return Math.min(datePackScale, base + DATE_TAG_BONUS_CAP);
}

export function datePackClassKey(b: SlopProfile): number {
  const c = datePackClassOf(datePackAnswersOf(b));
  const baseKey = GOALS.indexOf(c.goal) * UNSTATED_COUNTS + c.unstated;
  return b.structuredTags && b.structuredTags.length > 0 ? baseKey + DATE_CLASS_STRIDE : baseKey;
}

export function datePackClassCap(a: SlopProfile, classKey: number, untouched: boolean, o: SlopPackOptions): number {
  if (!Number.isInteger(classKey) || classKey < 0 || classKey >= DATE_CLASS_STRIDE * 2) {
    throw new RangeError(`not a Date pack class key: ${classKey}`);
  }
  const partnerHasTags = classKey >= DATE_CLASS_STRIDE;
  const baseKey = partnerHasTags ? classKey - DATE_CLASS_STRIDE : classKey;
  const goal = GOALS[Math.floor(baseKey / UNSTATED_COUNTS)];
  if (goal === undefined) throw new RangeError(`not a Date pack class key: ${classKey}`);
  const baseCap = classCapOf(datePackSeekerOf(a, o), { goal, unstated: baseKey % UNSTATED_COUNTS }, untouched);
  if (!partnerHasTags || !a.structuredTags?.length) return baseCap;
  return Math.min(datePackScale, baseCap + DATE_TAG_BONUS_CAP);
}
