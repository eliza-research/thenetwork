// GENERATED from spec/teenIntroSwitch.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type JudgeVerdict as automatedReview_JudgeVerdict, type VerdictWord as automatedReview_VerdictWord, type Rubric as automatedReview_Rubric, type Approver as automatedReview_Approver, type ReviewPhase as automatedReview_ReviewPhase, type AutomatedReview as automatedReview_AutomatedReview, type JudgeCall as automatedReview_JudgeCall, type JudgeClaim as automatedReview_JudgeClaim, type SimStaffAction as automatedReview_SimStaffAction, type ModelTier as automatedReview_ModelTier, type HoldCategory as automatedReview_HoldCategory, initial as automatedReview_initial, maxJudgeClaims as automatedReview_maxJudgeClaims, judgeMinLeadMs as automatedReview_judgeMinLeadMs, judgeCallDeadlineMs as automatedReview_judgeCallDeadlineMs, judgeLeaseMarginMs as automatedReview_judgeLeaseMarginMs, judgeLeaseMs as automatedReview_judgeLeaseMs, judgeCallsPerRun as automatedReview_judgeCallsPerRun, judgeWaitLimitMs as automatedReview_judgeWaitLimitMs, reviewJudgmentRetentionMs as automatedReview_reviewJudgmentRetentionMs, flaggedPairRetentionMs as automatedReview_flaggedPairRetentionMs, reviewOpen as automatedReview_reviewOpen, contactApproved as automatedReview_contactApproved, alwaysApprovalNamesApprover as automatedReview_alwaysApprovalNamesApprover, canRecordJudgment as automatedReview_canRecordJudgment, recordJudgment as automatedReview_recordJudgment, lawGatesBeatTheJudge as automatedReview_lawGatesBeatTheJudge, lawOnlyAnApprovalApproves as automatedReview_lawOnlyAnApprovalApproves, lawChangedPacketNeverApproves as automatedReview_lawChangedPacketNeverApproves, lawLateJudgmentExpires as automatedReview_lawLateJudgmentExpires, canHoldUnjudged as automatedReview_canHoldUnjudged, holdUnjudged as automatedReview_holdUnjudged, lawPausedMatchingHoldsNothing as automatedReview_lawPausedMatchingHoldsNothing, canStaffDecide as automatedReview_canStaffDecide, staffDecide as automatedReview_staffDecide, canStaffReroll as automatedReview_canStaffReroll, staffReroll as automatedReview_staffReroll, lawAwaitingItemNeedsTheJudge as automatedReview_lawAwaitingItemNeedsTheJudge, stepHeldItemNeedsStaff as automatedReview_stepHeldItemNeedsStaff, stepRerollStartsNewRevision as automatedReview_stepRerollStartsNewRevision, canStopApproved as automatedReview_canStopApproved, stopApproved as automatedReview_stopApproved, lawRevealedItemCannotBeStopped as automatedReview_lawRevealedItemCannotBeStopped, stepStopEndsOnlyAnApproval as automatedReview_stepStopEndsOnlyAnApproval, canExpireReview as automatedReview_canExpireReview, expireReview as automatedReview_expireReview, canCloseReview as automatedReview_canCloseReview, closeReview as automatedReview_closeReview, stepDecidedReviewStaysDecided as automatedReview_stepDecidedReviewStaysDecided, sometimesJudgeApproves as automatedReview_sometimesJudgeApproves, sometimesHeldForStaff as automatedReview_sometimesHeldForStaff, sometimesStaffApproves as automatedReview_sometimesStaffApproves, sometimesExpires as automatedReview_sometimesExpires, sometimesStopped as automatedReview_sometimesStopped, judgeVerdictOf as automatedReview_judgeVerdictOf, lawUnparsedReplyNeverApproves as automatedReview_lawUnparsedReplyNeverApproves, lawMinorApprovalNeedsMinorChecks as automatedReview_lawMinorApprovalNeedsMinorChecks, lawFlagNeedsReason as automatedReview_lawFlagNeedsReason, reviewRubric as automatedReview_reviewRubric, lawMinorRosterGetsStrictRubric as automatedReview_lawMinorRosterGetsStrictRubric, judgeCallDecision as automatedReview_judgeCallDecision, uncalledVerdict as automatedReview_uncalledVerdict, verdictAtRecord as automatedReview_verdictAtRecord, lawFreshFlagBeatsApproval as automatedReview_lawFreshFlagBeatsApproval, lawSuspectPacketNeverApproves as automatedReview_lawSuspectPacketNeverApproves, lawPriorFlagNeverApproves as automatedReview_lawPriorFlagNeverApproves, lawSpentBudgetNeverCalls as automatedReview_lawSpentBudgetNeverCalls, lawCallHasLeadTime as automatedReview_lawCallHasLeadTime, judgeClaimDecision as automatedReview_judgeClaimDecision, lawDecidedRowIsReused as automatedReview_lawDecidedRowIsReused, lawClaimsAreBounded as automatedReview_lawClaimsAreBounded, lawLeaseOutlastsCall as automatedReview_lawLeaseOutlastsCall, judgmentRetained as automatedReview_judgmentRetained, flaggedPairActive as automatedReview_flaggedPairActive, simulatedJudgeAnswers as automatedReview_simulatedJudgeAnswers, simulatedJudgeVerdict as automatedReview_simulatedJudgeVerdict, simulatedStaffAction as automatedReview_simulatedStaffAction, lawStandInApprovesWithoutExceptions as automatedReview_lawStandInApprovesWithoutExceptions, lawStandInHoldsSomeItems as automatedReview_lawStandInHoldsSomeItems, lawStandInIsSilentSometimes as automatedReview_lawStandInIsSilentSometimes, defaultShardsPerCity as automatedReview_defaultShardsPerCity, minCityRequestCeiling as automatedReview_minCityRequestCeiling, defaultRequestsPerThousandMau as automatedReview_defaultRequestsPerThousandMau, maxCityRequestCeiling as automatedReview_maxCityRequestCeiling, safetyHoldTargetBps as automatedReview_safetyHoldTargetBps, safetyHoldKillBps as automatedReview_safetyHoldKillBps, minorRubricRequiresFrontierModel as automatedReview_minorRubricRequiresFrontierModel, cityDailyRequestCeiling as automatedReview_cityDailyRequestCeiling, shardRequestQuota as automatedReview_shardRequestQuota, shardBudgetMicros as automatedReview_shardBudgetMicros, shardCanReserve as automatedReview_shardCanReserve, holdCategoryForCall as automatedReview_holdCategoryForCall, holdCategoryForVerdict as automatedReview_holdCategoryForVerdict, safetyHoldKillTripped as automatedReview_safetyHoldKillTripped, lawMinorRubricRequiresFrontierModel as automatedReview_lawMinorRubricRequiresFrontierModel, lawAdultRubricMayUseApprovedTier as automatedReview_lawAdultRubricMayUseApprovedTier, lawCityQuotaScalesToSixtyThousand as automatedReview_lawCityQuotaScalesToSixtyThousand, lawShardQuotaCoversCityCeiling as automatedReview_lawShardQuotaCoversCityCeiling, lawShardReservationRespectsCaps as automatedReview_lawShardReservationRespectsCaps, lawSafetyFlagsAlwaysSafetyHold as automatedReview_lawSafetyFlagsAlwaysSafetyHold, lawQuotaExhaustionIsCapacityHold as automatedReview_lawQuotaExhaustionIsCapacityHold, lawApprovalIsNeverHeld as automatedReview_lawApprovalIsNeverHeld, reviewCorpusSha256 as automatedReview_reviewCorpusSha256, reviewCorpusComplete as automatedReview_reviewCorpusComplete, lawReviewCorpusNeedsBothRubrics as automatedReview_lawReviewCorpusNeedsBothRubrics } from "./automatedReview.ts";


/** Story: Meet only in public in the daytime / A teen meeting is at a meeting spot between 10:00 and 19:00 (spec/teenIntroSwitch.md) */
export const teenMeetingFirstMinute: number = 600;
/** Story: Meet only in public in the daytime / A teen meeting is at a meeting spot between 10:00 and 19:00 (spec/teenIntroSwitch.md) */
export const teenMeetingLastMinute: number = 1140;
/** Story: Meet only in public in the daytime / A teen meeting is at a meeting spot between 10:00 and 19:00 (spec/teenIntroSwitch.md) */
export const teenMeetingMs: number = 7200000;
/** Story: Meet only in public in the daytime / A teen meeting is at a meeting spot between 10:00 and 19:00 (spec/teenIntroSwitch.md) */
export const teenNearbyWindowMs: number = 7200000;
/** Story: Meet only in public in the daytime / A teen meeting is at a meeting spot between 10:00 and 19:00 (spec/teenIntroSwitch.md) */
export const teenOpenItemHorizonMs: number = 432000000;

/** Story: Stop teen introductions at once / Teen introductions are on unless a stop is recorded (spec/teenIntroSwitch.md) @throws {never} */
//@ pure
export function teenIntrosStoredOn(appOffersTeenLane: boolean, stopRecorded: boolean): boolean {
  return appOffersTeenLane && !stopRecorded;
}

/** Story: Stop teen introductions at once / Teen introductions are on unless a stop is recorded (spec/teenIntroSwitch.md) @throws {never} */
//@ pure
export function lawOnByDefault(appOffersTeenLane: boolean): boolean {
  //@ ensures \result === true
  return teenIntrosStoredOn(appOffersTeenLane, false) === appOffersTeenLane;
}

/** Story: Stop teen introductions at once / Teen introductions are on unless a stop is recorded (spec/teenIntroSwitch.md) @throws {never} */
//@ pure
export function lawStopRecordTurnsItOff(appOffersTeenLane: boolean): boolean {
  //@ ensures \result === true
  return !teenIntrosStoredOn(appOffersTeenLane, true);
}

/** Story: Stop teen introductions at once / The switch turns on only in an app that offers teen friendship (spec/teenIntroSwitch.md) @throws {never} */
//@ pure
export function teenIntroSwitchAllowed(on: boolean, appOffersTeenLane: boolean): boolean {
  return !on || appOffersTeenLane;
}

/** Story: Stop teen introductions at once / The switch turns on only in an app that offers teen friendship (spec/teenIntroSwitch.md) @throws {never} */
//@ pure
export function lawSwitchOnOnlyWhereOffered(on: boolean): boolean {
  //@ ensures \result === true
  return teenIntroSwitchAllowed(on, false) === !on;
}

/** Story: Stop each teen item that no longer passes the rule / A teen item continues only while the switch is on and the rule holds (spec/teenIntroSwitch.md) @throws {never} */
//@ pure
export function teenItemContinues(switchOn: boolean, rosterHasMinor: boolean, ruleHolds: boolean): boolean {
  return !rosterHasMinor || (switchOn && ruleHolds);
}

/** Story: Stop each teen item that no longer passes the rule / A teen item continues only while the switch is on and the rule holds (spec/teenIntroSwitch.md) @throws {never} */
//@ pure
export function lawSwitchOffEndsTeenItems(rosterHasMinor: boolean, ruleHolds: boolean): boolean {
  //@ ensures \result === true
  return teenItemContinues(false, rosterHasMinor, ruleHolds) === !rosterHasMinor;
}

/** Story: Stop each teen item that no longer passes the rule / A teen item continues only while the switch is on and the rule holds (spec/teenIntroSwitch.md) @throws {never} */
//@ pure
export function lawAdultItemsIgnoreTheSwitch(switchOn: boolean, ruleHolds: boolean): boolean {
  //@ ensures \result === true
  return teenItemContinues(switchOn, false, ruleHolds);
}

/** Story: Judge each teen introduction with the strict rubric / A teen item is approved by the judge with the strict rubric or by staff (spec/teenIntroSwitch.md) @throws {never} */
//@ pure
export function lawTeenRosterIsJudgedStrictly(rosterHasMinor: boolean): boolean {
  //@ ensures \result === true
  return !rosterHasMinor || automatedReview_reviewRubric(rosterHasMinor) === "MinorRubric";
}

/** Story: Meet only in public in the daytime / A teen meeting is at a meeting spot between 10:00 and 19:00 (spec/teenIntroSwitch.md) @throws {never} */
//@ pure
export function teenMeetingAllowed(rosterHasMinor: boolean, packVenue: boolean, startMinute: number, endMinute: number, adultSessionNearby: boolean): boolean {
  return !rosterHasMinor || (!packVenue && startMinute >= teenMeetingFirstMinute && endMinute <= teenMeetingLastMinute && !adultSessionNearby);
}

/** Story: Meet only in public in the daytime / A teen meeting is at a meeting spot between 10:00 and 19:00 (spec/teenIntroSwitch.md) @throws {never} */
//@ pure
export function lawTeenMeetingIsDaytimePublic(packVenue: boolean, startMinute: number, endMinute: number, adultSessionNearby: boolean): boolean {
  //@ ensures \result === true
  return !teenMeetingAllowed(true, packVenue, startMinute, endMinute, adultSessionNearby) || (!packVenue && startMinute >= teenMeetingFirstMinute && endMinute <= teenMeetingLastMinute && !adultSessionNearby);
}

/** Story: Meet only in public in the daytime / A teen meeting is at a meeting spot between 10:00 and 19:00 (spec/teenIntroSwitch.md) @throws {never} */
//@ pure
export function lawTeenMeetingBoundsAreInclusive(rosterHasMinor: boolean): boolean {
  //@ ensures \result === true
  return teenMeetingAllowed(rosterHasMinor, false, 600, 1140, false);
}

/** Story: Meet only in public in the daytime / A teen meeting is at a meeting spot between 10:00 and 19:00 (spec/teenIntroSwitch.md) @throws {never} */
//@ pure
export function lawTeenMeetingRefusesOutsideTheDay(endMinute: number): boolean {
  //@ ensures \result === true
  return !teenMeetingAllowed(true, false, 599, endMinute, false) && !teenMeetingAllowed(true, false, 600, 1141, false);
}

/** Story: Meet only in public in the daytime / A teen meeting is at a meeting spot between 10:00 and 19:00 (spec/teenIntroSwitch.md) @throws {never} */
//@ pure
export function lawTeenMeetingRefusesAPackVenueOrANearbyAdult(packVenue: boolean): boolean {
  //@ ensures \result === true
  return !teenMeetingAllowed(true, true, 600, 1140, false) && !teenMeetingAllowed(true, packVenue, 600, 1140, true);
}

/** Story: Share only interests in a teen introduction / A teen roster uses interest and boundary facets only (spec/teenIntroSwitch.md) @throws {never} */
//@ pure
export function teenFacetAllowed(kind: string): boolean {
  return kind === "interest" || kind === "boundary";
}

/** Story: Share only interests in a teen introduction / A teen roster uses interest and boundary facets only (spec/teenIntroSwitch.md) @throws {never} */
//@ pure
export function lawTeenFactsAndSchedulesAreRefused(kind: string): boolean {
  //@ ensures \result === true
  return !(kind === "fact" || kind === "availability_pattern") || !teenFacetAllowed(kind);
}
