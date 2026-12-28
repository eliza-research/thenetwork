// GENERATED from spec/lovePackValue.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Value a first date from stated answers / Each stated answer gives a factor from a fixed table (spec/lovePackValue.md) */
export type LoveGoal = "LoveGoalCasual" | "LoveGoalLongTerm" | "LoveGoalUnsure" | "LoveGoalUnstated";
/** Story: Value a first date from stated answers / Each stated answer gives a factor from a fixed table (spec/lovePackValue.md) */
export type LoveHabit = "LoveHabitNever" | "LoveHabitOccasional" | "LoveHabitRegular" | "LoveHabitUnstated";
/** Story: Value a first date from stated answers / Each stated answer gives a factor from a fixed table (spec/lovePackValue.md) */
export type LoveKids = "LoveKidsYes" | "LoveKidsNo" | "LoveKidsOpen" | "LoveKidsUnstated";
/** Story: Value a first date from stated answers / Each stated answer gives a factor from a fixed table (spec/lovePackValue.md) */
export type LovePolitics = "LovePoliticsLeft" | "LovePoliticsRight" | "LovePoliticsMiddle" | "LovePoliticsUnstated";
/** Story: Value a first date from stated answers / Each stated answer gives a factor from a fixed table (spec/lovePackValue.md) */
export interface LovePackAnswers { goal: LoveGoal; smoking: LoveHabit; drinking: LoveHabit; religionImportance: number; politics: LovePolitics; hasKids: LoveKids; wantsKids: LoveKids }
/** Story: Value a first date from stated answers / Shared interests, the planned activity, logistics and body type give factors from fixed tables (spec/lovePackValue.md) */
export type LoveBodyFit = "LoveBodyWanted" | "LoveBodyNotWanted" | "LoveBodyUnrated";
/** Story: Value a first date from stated answers / Shared interests, the planned activity, logistics and body type give factors from fixed tables (spec/lovePackValue.md) */
export type LoveSlots = "LoveSlotsShared" | "LoveSlotsApart" | "LoveSlotsUnknown";
/** Story: Value a first date from stated answers / A measured factor counts only up to the seeker's ceiling (spec/lovePackValue.md) */
export interface LovePackSeeker { answers: LovePackAnswers; statesDealbreakers: boolean; statesType: boolean; statesBodyPrefs: boolean; statesFreeSlots: boolean; tasteCeiling: number; bodyLearnedCeiling: number }
/** Story: Value a first date from stated answers / The factors multiply in a fixed order with a fixed rounding rule (spec/lovePackValue.md) */
export interface LovePackFactors { goal: number; smoking: number; drinking: number; religion: number; politics: number; kids: number; unstated: number; hiddenSmoking: number; hiddenDrinking: number; hiddenHasKids: number; hiddenWantsKids: number; hiddenReligion: number; hiddenPolitics: number; interests: number; activity: number; typeFit: number; taste: number; slots: number; body: number; bodyLearned: number }
/** Story: Value a first date from stated answers / The directed pack value is the product of the factors of one pair (spec/lovePackValue.md) */
export interface LovePackCheap { sharedInterests: number; typeFit: number; bodyFit: LoveBodyFit; slots: LoveSlots }
/** Story: Value a first date from stated answers / The directed pack value is the product of the factors of one pair (spec/lovePackValue.md) */
export interface LovePackPair { cheap: LovePackCheap; activityMiss: boolean; taste: number; bodyLearned: number }
/** Story: Skip partners whose pack value cannot reach the floor / A partner class has a cap that is at least the pair bound of every partner in it (spec/lovePackValue.md) */
export interface LovePackClass { goal: LoveGoal; unstated: number }

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/lovePackValue.md","transitions":{},"guards":{},"schemas":{"LoveGoal":"Story: Value a first date from stated answers / Each stated answer gives a factor from a fixed table","LoveHabit":"Story: Value a first date from stated answers / Each stated answer gives a factor from a fixed table","LoveKids":"Story: Value a first date from stated answers / Each stated answer gives a factor from a fixed table","LovePolitics":"Story: Value a first date from stated answers / Each stated answer gives a factor from a fixed table","LovePackAnswers":"Story: Value a first date from stated answers / Each stated answer gives a factor from a fixed table","LoveBodyFit":"Story: Value a first date from stated answers / Shared interests, the planned activity, logistics and body type give factors from fixed tables","LoveSlots":"Story: Value a first date from stated answers / Shared interests, the planned activity, logistics and body type give factors from fixed tables","LovePackSeeker":"Story: Value a first date from stated answers / A measured factor counts only up to the seeker's ceiling","LovePackFactors":"Story: Value a first date from stated answers / The factors multiply in a fixed order with a fixed rounding rule","LovePackCheap":"Story: Value a first date from stated answers / The directed pack value is the product of the factors of one pair","LovePackPair":"Story: Value a first date from stated answers / The directed pack value is the product of the factors of one pair","LovePackClass":"Story: Skip partners whose pack value cannot reach the floor / A partner class has a cap that is at least the pair bound of every partner in it"}};

/** Story: Value a first date from stated answers / Each stated answer gives a factor from a fixed table (spec/lovePackValue.md) */
export const lovePackScale: number = 1000;
/** Story: Value a first date from stated answers / A measured factor counts only up to the seeker's ceiling (spec/lovePackValue.md) */
export const lovePackBoostMost: number = 3000;
/** Story: Value a first date from stated answers / A measured factor counts only up to the seeker's ceiling (spec/lovePackValue.md) */
export const loveTypeCeiling: number = 1222;
/** Story: Value a first date from stated answers / The factors multiply in a fixed order with a fixed rounding rule (spec/lovePackValue.md) */
export const lovePackMicro: number = 1000000;
/** Story: Skip partners whose pack value cannot reach the floor / A partner class has a cap that is at least the pair bound of every partner in it (spec/lovePackValue.md) */
export const lovePackClassUnstatedMost: number = 3;

/** Story: Value a first date from stated answers / Each stated answer gives a factor from a fixed table (spec/lovePackValue.md) @throws {never} */
//@ pure
export function loveGoalFactor(own: LoveGoal, other: LoveGoal): number {
  return own === "LoveGoalUnstated" || other === "LoveGoalUnstated" ? 850 : ((own === "LoveGoalCasual" && other === "LoveGoalLongTerm") || (own === "LoveGoalLongTerm" && other === "LoveGoalCasual") ? 600 : (own !== other ? 850 : 1000));
}

/** Story: Value a first date from stated answers / Each stated answer gives a factor from a fixed table (spec/lovePackValue.md) @throws {never} */
//@ pure
export function loveHabitClash(own: LoveHabit, other: LoveHabit, clash: number): number {
  return (own === "LoveHabitNever" && other === "LoveHabitRegular") || (own === "LoveHabitRegular" && other === "LoveHabitNever") ? clash : 1000;
}

/** Story: Value a first date from stated answers / Each stated answer gives a factor from a fixed table (spec/lovePackValue.md) @throws {never} */
//@ pure
export function loveReligionClash(own: number, other: number): number {
  const local_0 = own > other ? exact_lovePackValue(own - other) : exact_lovePackValue(other - own);
  return own >= 0 && other >= 0 && local_0 >= 2 ? 850 : 1000;
}

/** Story: Value a first date from stated answers / Each stated answer gives a factor from a fixed table (spec/lovePackValue.md) @throws {never} */
//@ pure
export function lovePoliticsClash(own: LovePolitics, other: LovePolitics): number {
  return (own === "LovePoliticsLeft" && other === "LovePoliticsRight") || (own === "LovePoliticsRight" && other === "LovePoliticsLeft") ? 750 : 1000;
}

/** Story: Value a first date from stated answers / Each stated answer gives a factor from a fixed table (spec/lovePackValue.md) @throws {never} */
//@ pure
export function loveKidsCounted(ownAnswers: LovePackAnswers): boolean {
  return ownAnswers.goal !== "LoveGoalCasual";
}

/** Story: Value a first date from stated answers / Each stated answer gives a factor from a fixed table (spec/lovePackValue.md) @throws {never} */
//@ pure
export function loveKidsClash(ownAnswers: LovePackAnswers, partner: LovePackAnswers): number {
  return loveKidsCounted(ownAnswers) && ((ownAnswers.wantsKids === "LoveKidsYes" && partner.wantsKids === "LoveKidsNo") || (ownAnswers.wantsKids === "LoveKidsNo" && partner.wantsKids === "LoveKidsYes")) ? 700 : 1000;
}

/** Story: Value a first date from stated answers / Each stated answer gives a factor from a fixed table (spec/lovePackValue.md) @throws {never} */
//@ pure
export function loveUnstatedCount(ownAnswers: LovePackAnswers, partner: LovePackAnswers): number {
  return exact_lovePackValue(exact_lovePackValue(exact_lovePackValue(exact_lovePackValue((ownAnswers.smoking === "LoveHabitUnstated" || partner.smoking === "LoveHabitUnstated" ? 1 : 0) + (ownAnswers.drinking === "LoveHabitUnstated" || partner.drinking === "LoveHabitUnstated" ? 1 : 0)) + (ownAnswers.religionImportance < 0 || partner.religionImportance < 0 ? 1 : 0)) + (ownAnswers.politics === "LovePoliticsUnstated" || partner.politics === "LovePoliticsUnstated" ? 1 : 0)) + (loveKidsCounted(ownAnswers) && (ownAnswers.wantsKids === "LoveKidsUnstated" || partner.wantsKids === "LoveKidsUnstated") ? 1 : 0));
}

/** Story: Value a first date from stated answers / Each stated answer gives a factor from a fixed table (spec/lovePackValue.md) @throws {never} */
//@ pure
export function loveUnstatedFactor(count: number): number {
  return count <= 0 ? 1000 : (count === 1 ? 970 : (count === 2 ? 941 : (count === 3 ? 913 : (count === 4 ? 885 : 859))));
}

/** Story: Value a first date from stated answers / A partner's answer that is often a dealbreaker counts when the seeker stated no dealbreakers (spec/lovePackValue.md) @throws {never} */
//@ pure
export function loveHiddenSmoking(ownAnswers: LovePackAnswers, partner: LovePackAnswers): number {
  return partner.smoking === "LoveHabitRegular" && (ownAnswers.smoking === "LoveHabitNever" || ownAnswers.smoking === "LoveHabitUnstated") ? 720 : 1000;
}

/** Story: Value a first date from stated answers / A partner's answer that is often a dealbreaker counts when the seeker stated no dealbreakers (spec/lovePackValue.md) @throws {never} */
//@ pure
export function loveHiddenDrinking(ownAnswers: LovePackAnswers, partner: LovePackAnswers): number {
  return partner.drinking === "LoveHabitRegular" && ownAnswers.drinking !== "LoveHabitRegular" ? 877 : 1000;
}

/** Story: Value a first date from stated answers / A partner's answer that is often a dealbreaker counts when the seeker stated no dealbreakers (spec/lovePackValue.md) @throws {never} */
//@ pure
export function loveHiddenHasKids(ownAnswers: LovePackAnswers, partner: LovePackAnswers): number {
  return partner.hasKids === "LoveKidsYes" && ownAnswers.hasKids !== "LoveKidsYes" ? 906 : 1000;
}

/** Story: Value a first date from stated answers / A partner's answer that is often a dealbreaker counts when the seeker stated no dealbreakers (spec/lovePackValue.md) @throws {never} */
//@ pure
export function loveHiddenWantsKids(ownAnswers: LovePackAnswers, partner: LovePackAnswers): number {
  return (partner.wantsKids === "LoveKidsYes" && ownAnswers.wantsKids === "LoveKidsNo") || (partner.wantsKids === "LoveKidsNo" && ownAnswers.wantsKids === "LoveKidsYes") ? 720 : 1000;
}

/** Story: Value a first date from stated answers / A partner's answer that is often a dealbreaker counts when the seeker stated no dealbreakers (spec/lovePackValue.md) @throws {never} */
//@ pure
export function loveHiddenReligion(ownAnswers: LovePackAnswers, partner: LovePackAnswers): number {
  return ownAnswers.religionImportance < 0 || partner.religionImportance < 0 ? 1000 : (partner.religionImportance >= 2 && ownAnswers.religionImportance === 0 ? 877 : (partner.religionImportance === 0 && ownAnswers.religionImportance >= 2 ? 720 : 1000));
}

/** Story: Value a first date from stated answers / A partner's answer that is often a dealbreaker counts when the seeker stated no dealbreakers (spec/lovePackValue.md) @throws {never} */
//@ pure
export function loveHiddenPolitics(ownAnswers: LovePackAnswers, partner: LovePackAnswers): number {
  return (partner.politics === "LovePoliticsRight" && ownAnswers.politics === "LovePoliticsLeft") || (partner.politics === "LovePoliticsLeft" && ownAnswers.politics === "LovePoliticsRight") ? 720 : 1000;
}

/** Story: Value a first date from stated answers / Shared interests, the planned activity, logistics and body type give factors from fixed tables (spec/lovePackValue.md) @throws {never} */
//@ pure
export function loveInterestFactor(shared: number): number {
  return shared <= 0 ? 880 : (shared === 1 ? 950 : 1000);
}

/** Story: Value a first date from stated answers / Shared interests, the planned activity, logistics and body type give factors from fixed tables (spec/lovePackValue.md) @throws {never} */
//@ pure
export function loveActivityFactor(activityMiss: boolean): number {
  return activityMiss ? 920 : 1000;
}

/** Story: Value a first date from stated answers / Shared interests, the planned activity, logistics and body type give factors from fixed tables (spec/lovePackValue.md) @throws {never} */
//@ pure
export function loveSlotsFactor(statesFreeSlots: boolean, slots: LoveSlots): number {
  return !statesFreeSlots ? 900 : (slots === "LoveSlotsShared" ? 1000 : (slots === "LoveSlotsApart" ? 750 : 900));
}

/** Story: Value a first date from stated answers / Shared interests, the planned activity, logistics and body type give factors from fixed tables (spec/lovePackValue.md) @throws {never} */
//@ pure
export function loveBodyFactor(statesBodyPrefs: boolean, bodyFit: LoveBodyFit): number {
  return !statesBodyPrefs ? 1000 : (bodyFit === "LoveBodyWanted" ? 1350 : (bodyFit === "LoveBodyNotWanted" ? 741 : 1000));
}

/** Story: Value a first date from stated answers / A measured factor counts only up to the seeker's ceiling (spec/lovePackValue.md) @throws {never} */
//@ pure
export function lovePackBoostTop(ceiling: number): number {
  return ceiling < 0 ? 0 : (ceiling > lovePackBoostMost ? lovePackBoostMost : ceiling);
}

/** Story: Value a first date from stated answers / A measured factor counts only up to the seeker's ceiling (spec/lovePackValue.md) @throws {never} */
//@ pure
export function lovePackBoost(factor: number, ceiling: number): number {
  const local_1 = lovePackBoostTop(ceiling);
  return factor < 0 ? 0 : (factor > local_1 ? local_1 : factor);
}

/** Story: Value a first date from stated answers / A measured factor counts only up to the seeker's ceiling (spec/lovePackValue.md) @throws {never} */
//@ pure
export function loveTypeTop(seeker: LovePackSeeker): number {
  return seeker.statesType ? loveTypeCeiling : lovePackScale;
}

/** Story: Value a first date from stated answers / A measured factor counts only up to the seeker's ceiling (spec/lovePackValue.md) @throws {never} */
//@ pure
export function loveBodyLearnedTop(seeker: LovePackSeeker): number {
  return seeker.statesBodyPrefs ? lovePackScale : lovePackBoostTop(seeker.bodyLearnedCeiling);
}

/** Story: Value a first date from stated answers / A measured factor counts only up to the seeker's ceiling (spec/lovePackValue.md) @throws {never} */
//@ pure
export function loveBodyLearnedFactor(seeker: LovePackSeeker, bodyLearned: number): number {
  return seeker.statesBodyPrefs ? lovePackScale : lovePackBoost(bodyLearned, seeker.bodyLearnedCeiling);
}

/** Story: Value a first date from stated answers / The factors multiply in a fixed order with a fixed rounding rule (spec/lovePackValue.md) @throws {never} */
//@ pure
export function lovePackTimes(running: number, factor: number): number {
  const local_2 = factor > 0 ? factor : 0;
  return quotient_lovePackValue(exact_lovePackValue(running * local_2), lovePackScale);
}

/** Story: Value a first date from stated answers / The factors multiply in a fixed order with a fixed rounding rule (spec/lovePackValue.md) @throws {never} */
//@ pure
export function lovePackProduct(factors: LovePackFactors): number {
  const local_3 = lovePackTimes(lovePackMicro, factors.goal);
  const local_4 = lovePackTimes(local_3, factors.smoking);
  const local_5 = lovePackTimes(local_4, factors.drinking);
  const local_6 = lovePackTimes(local_5, factors.religion);
  const local_7 = lovePackTimes(local_6, factors.politics);
  const local_8 = lovePackTimes(local_7, factors.kids);
  const local_9 = lovePackTimes(local_8, factors.unstated);
  const local_10 = lovePackTimes(local_9, factors.hiddenSmoking);
  const local_11 = lovePackTimes(local_10, factors.hiddenDrinking);
  const local_12 = lovePackTimes(local_11, factors.hiddenHasKids);
  const local_13 = lovePackTimes(local_12, factors.hiddenWantsKids);
  const local_14 = lovePackTimes(local_13, factors.hiddenReligion);
  const local_15 = lovePackTimes(local_14, factors.hiddenPolitics);
  const local_16 = lovePackTimes(local_15, factors.interests);
  const local_17 = lovePackTimes(local_16, factors.activity);
  const local_18 = lovePackTimes(local_17, factors.typeFit);
  const local_19 = lovePackTimes(local_18, factors.taste);
  const local_20 = local_19 > lovePackMicro ? lovePackMicro : local_19;
  const local_21 = lovePackTimes(local_20, factors.slots);
  const local_22 = lovePackTimes(local_21, factors.body);
  const local_23 = lovePackTimes(local_22, factors.bodyLearned);
  const local_24 = quotient_lovePackValue(exact_lovePackValue(local_23 + quotient_lovePackValue(lovePackScale, 2)), lovePackScale);
  return local_24 > lovePackScale ? lovePackScale : local_24;
}

/** Story: Value a first date from stated answers / The factors multiply in a fixed order with a fixed rounding rule (spec/lovePackValue.md) @throws {never} */
//@ pure
export function lovePackFactorsAtMost(lower: LovePackFactors, upper: LovePackFactors): boolean {
  return lower.goal <= upper.goal && lower.smoking <= upper.smoking && lower.drinking <= upper.drinking && lower.religion <= upper.religion && lower.politics <= upper.politics && lower.kids <= upper.kids && lower.unstated <= upper.unstated && lower.hiddenSmoking <= upper.hiddenSmoking && lower.hiddenDrinking <= upper.hiddenDrinking && lower.hiddenHasKids <= upper.hiddenHasKids && lower.hiddenWantsKids <= upper.hiddenWantsKids && lower.hiddenReligion <= upper.hiddenReligion && lower.hiddenPolitics <= upper.hiddenPolitics && lower.interests <= upper.interests && lower.activity <= upper.activity && lower.typeFit <= upper.typeFit && lower.taste <= upper.taste && lower.slots <= upper.slots && lower.body <= upper.body && lower.bodyLearned <= upper.bodyLearned;
}

/** Story: Value a first date from stated answers / The factors multiply in a fixed order with a fixed rounding rule (spec/lovePackValue.md) @throws {never} */
//@ pure
export function lawLovePackProductBounded(lower: LovePackFactors): boolean {
  //@ ensures \result === true
  const local_25 = lovePackProduct(lower);
  return 0 <= local_25 && local_25 <= lovePackScale;
}

/** Story: Value a first date from stated answers / The factors multiply in a fixed order with a fixed rounding rule (spec/lovePackValue.md) @throws {never} */
//@ pure
export function lawLovePackProductMonotone(lower: LovePackFactors, upper: LovePackFactors): boolean {
  //@ ensures \result === true
  return !lovePackFactorsAtMost(lower, upper) || lovePackProduct(lower) <= lovePackProduct(upper);
}

/** Story: Value a first date from stated answers / The directed pack value is the product of the factors of one pair (spec/lovePackValue.md) @throws {never} */
//@ pure
export function lovePackAnswerFactors(seeker: LovePackSeeker, partner: LovePackAnswers, cheap: LovePackCheap): LovePackFactors {
  const local_26: LovePackAnswers = seeker.answers;
  const local_27 = !seeker.statesDealbreakers;
  return { goal: loveGoalFactor(local_26.goal, partner.goal), smoking: loveHabitClash(local_26.smoking, partner.smoking, 800), drinking: loveHabitClash(local_26.drinking, partner.drinking, 850), religion: loveReligionClash(local_26.religionImportance, partner.religionImportance), politics: lovePoliticsClash(local_26.politics, partner.politics), kids: loveKidsClash(local_26, partner), unstated: loveUnstatedFactor(loveUnstatedCount(local_26, partner)), hiddenSmoking: local_27 ? loveHiddenSmoking(local_26, partner) : 1000, hiddenDrinking: local_27 ? loveHiddenDrinking(local_26, partner) : 1000, hiddenHasKids: local_27 ? loveHiddenHasKids(local_26, partner) : 1000, hiddenWantsKids: local_27 ? loveHiddenWantsKids(local_26, partner) : 1000, hiddenReligion: local_27 ? loveHiddenReligion(local_26, partner) : 1000, hiddenPolitics: local_27 ? loveHiddenPolitics(local_26, partner) : 1000, interests: loveInterestFactor(cheap.sharedInterests), activity: 1000, typeFit: lovePackBoost(cheap.typeFit, loveTypeTop(seeker)), taste: lovePackBoostTop(seeker.tasteCeiling), slots: loveSlotsFactor(seeker.statesFreeSlots, cheap.slots), body: loveBodyFactor(seeker.statesBodyPrefs, cheap.bodyFit), bodyLearned: loveBodyLearnedTop(seeker) };
}

/** Story: Value a first date from stated answers / The directed pack value is the product of the factors of one pair (spec/lovePackValue.md) @throws {never} */
//@ pure
export function lovePackPairFactors(seeker: LovePackSeeker, partner: LovePackAnswers, pair: LovePackPair): LovePackFactors {
  const local_28: LovePackFactors = lovePackAnswerFactors(seeker, partner, pair.cheap);
  return { ...local_28, activity: loveActivityFactor(pair.activityMiss), taste: lovePackBoost(pair.taste, seeker.tasteCeiling), bodyLearned: loveBodyLearnedFactor(seeker, pair.bodyLearned) };
}

/** Story: Value a first date from stated answers / The directed pack value is the product of the factors of one pair (spec/lovePackValue.md) @throws {never} */
//@ pure
export function lovePackValue(seeker: LovePackSeeker, partner: LovePackAnswers, pair: LovePackPair): number {
  return lovePackProduct(lovePackPairFactors(seeker, partner, pair));
}

/** Story: Value a first date from stated answers / The directed pack value is the product of the factors of one pair (spec/lovePackValue.md) @throws {never} */
//@ pure
export function lawLovePackValueBounded(seeker: LovePackSeeker, partner: LovePackAnswers, pair: LovePackPair): boolean {
  //@ ensures \result === true
  const local_29 = lovePackValue(seeker, partner, pair);
  return 0 <= local_29 && local_29 <= lovePackScale;
}

/** Story: Skip partners whose pack value cannot reach the floor / The pair bound needs only the cheap pair inputs and is at least the pack value (spec/lovePackValue.md) @throws {never} */
//@ pure
export function lovePackPairBound(seeker: LovePackSeeker, partner: LovePackAnswers, cheap: LovePackCheap): number {
  return lovePackProduct(lovePackAnswerFactors(seeker, partner, cheap));
}

/** Story: Skip partners whose pack value cannot reach the floor / The pair bound needs only the cheap pair inputs and is at least the pack value (spec/lovePackValue.md) @throws {never} */
//@ pure
export function lawLovePackPairBound(seeker: LovePackSeeker, partner: LovePackAnswers, pair: LovePackPair): boolean {
  //@ ensures \result === true
  return lovePackValue(seeker, partner, pair) <= lovePackPairBound(seeker, partner, pair.cheap);
}

/** Story: Skip partners whose pack value cannot reach the floor / A partner class has a cap that is at least the pair bound of every partner in it (spec/lovePackValue.md) @throws {never} */
//@ pure
export function lovePackPartnerUnstated(partner: LovePackAnswers): number {
  return exact_lovePackValue(exact_lovePackValue(exact_lovePackValue((partner.smoking === "LoveHabitUnstated" ? 1 : 0) + (partner.drinking === "LoveHabitUnstated" ? 1 : 0)) + (partner.religionImportance < 0 ? 1 : 0)) + (partner.politics === "LovePoliticsUnstated" ? 1 : 0));
}

/** Story: Skip partners whose pack value cannot reach the floor / A partner class has a cap that is at least the pair bound of every partner in it (spec/lovePackValue.md) @throws {never} */
//@ pure
export function lovePackClassOf(partner: LovePackAnswers): LovePackClass {
  const local_30 = lovePackPartnerUnstated(partner);
  return { goal: partner.goal, unstated: local_30 > lovePackClassUnstatedMost ? lovePackClassUnstatedMost : local_30 };
}

/** Story: Skip partners whose pack value cannot reach the floor / A partner class has a cap that is at least the pair bound of every partner in it (spec/lovePackValue.md) @throws {never} */
//@ pure
export function loveSeekerUnstated(ownAnswers: LovePackAnswers): number {
  return exact_lovePackValue(exact_lovePackValue(exact_lovePackValue(exact_lovePackValue((ownAnswers.smoking === "LoveHabitUnstated" ? 1 : 0) + (ownAnswers.drinking === "LoveHabitUnstated" ? 1 : 0)) + (ownAnswers.religionImportance < 0 ? 1 : 0)) + (ownAnswers.politics === "LovePoliticsUnstated" ? 1 : 0)) + (loveKidsCounted(ownAnswers) && ownAnswers.wantsKids === "LoveKidsUnstated" ? 1 : 0));
}

/** Story: Skip partners whose pack value cannot reach the floor / A partner class has a cap that is at least the pair bound of every partner in it (spec/lovePackValue.md) @throws {never} */
//@ pure
export function lovePackClassCap(seeker: LovePackSeeker, partnerClass: LovePackClass, untouched: boolean): number {
  const local_31 = loveSeekerUnstated(seeker.answers);
  const local_32 = local_31 > partnerClass.unstated ? local_31 : partnerClass.unstated;
  return lovePackProduct(({ goal: loveGoalFactor(seeker.answers.goal, partnerClass.goal), smoking: 1000, drinking: 1000, religion: 1000, politics: 1000, kids: 1000, unstated: loveUnstatedFactor(local_32), hiddenSmoking: 1000, hiddenDrinking: 1000, hiddenHasKids: 1000, hiddenWantsKids: 1000, hiddenReligion: 1000, hiddenPolitics: 1000, interests: untouched ? loveInterestFactor(0) : 1000, activity: 1000, typeFit: loveTypeTop(seeker), taste: lovePackBoostTop(seeker.tasteCeiling), slots: untouched || !seeker.statesFreeSlots ? 900 : 1000, body: seeker.statesBodyPrefs ? 1350 : 1000, bodyLearned: loveBodyLearnedTop(seeker) } as LovePackFactors));
}

/** Story: Skip partners whose pack value cannot reach the floor / A partner class has a cap that is at least the pair bound of every partner in it (spec/lovePackValue.md) @throws {never} */
//@ pure
export function lawLovePackClassCap(seeker: LovePackSeeker, partner: LovePackAnswers, pair: LovePackPair, untouched: boolean): boolean {
  //@ ensures \result === true
  const local_33 = lovePackClassCap(seeker, lovePackClassOf(partner), untouched);
  return !(!untouched || (pair.cheap.sharedInterests <= 0 && pair.cheap.slots !== "LoveSlotsShared")) || (lovePackPairBound(seeker, partner, pair.cheap) <= local_33 && lovePackValue(seeker, partner, pair) <= local_33);
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_lovePackValue(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}

/** Whole-number division as Quint does it: towards zero. */
//@ pure
export function quotient_lovePackValue(a: number, b: number): number {
  //@ requires b !== 0
  if (b === 0) throw new RangeError("an integer cannot be divided by zero");
  return (a < 0 === b < 0 ? 1 : -1) * Math.floor(Math.abs(a) / Math.abs(b)) + 0;
}
