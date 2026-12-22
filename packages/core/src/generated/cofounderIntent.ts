// GENERATED from spec/cofounderIntent.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type MatchLane as matchLane_MatchLane, type LaneShape as matchLane_LaneShape, type LaneSide as matchLane_LaneSide, type LaneLimits as matchLane_LaneLimits, type LaneWeights as matchLane_LaneWeights, laneShape as matchLane_laneShape, laneSidesCompatible as matchLane_laneSidesCompatible, lawLaneSidesSymmetric as matchLane_lawLaneSidesSymmetric, standingCeiling as matchLane_standingCeiling, standingUncertaintyCeiling as matchLane_standingUncertaintyCeiling, laneLimits as matchLane_laneLimits, lawLaneLimitsWellFormed as matchLane_lawLaneLimitsWellFormed, laneWeights as matchLane_laneWeights, lawLaneWeightsWellFormed as matchLane_lawLaneWeightsWellFormed, laneOffset as matchLane_laneOffset, lawLaneOffsetAntisymmetric as matchLane_lawLaneOffsetAntisymmetric, lanePairValue as matchLane_lanePairValue, lawLanePairValueSymmetric as matchLane_lawLanePairValueSymmetric, laneOffered as matchLane_laneOffered, lawEveryAppHasALane as matchLane_lawEveryAppHasALane, teenFriendApp as matchLane_teenFriendApp, teenFriendLane as matchLane_teenFriendLane, teenFriendCategory as matchLane_teenFriendCategory, teenGroupPlanApp as matchLane_teenGroupPlanApp, lawTeenLanesOnlyInFriendApps as matchLane_lawTeenLanesOnlyInFriendApps, lawNoTeenOnLoveOrCareer as matchLane_lawNoTeenOnLoveOrCareer, lawTeenFriendLaneSameOnBothApps as matchLane_lawTeenFriendLaneSameOnBothApps, lawNtwrkTeenCategoryIsSocial as matchLane_lawNtwrkTeenCategoryIsSocial, lawTeenFriendLaneIsOffered as matchLane_lawTeenFriendLaneIsOffered, lawTeenPlansOnlyOnFriendship as matchLane_lawTeenPlansOnlyOnFriendship, lawNoTeenDateOrWork as matchLane_lawNoTeenDateOrWork, lawNoTeenExchange as matchLane_lawNoTeenExchange, teenGenerator as matchLane_teenGenerator, lawTeenGeneratorOnlyInFriendApps as matchLane_lawTeenGeneratorOnlyInFriendApps, lawNtwrkHasNoTeenPlans as matchLane_lawNtwrkHasNoTeenPlans, lawRepeatsAndContributorsNeverTeen as matchLane_lawRepeatsAndContributorsNeverTeen } from "./matchLane.ts";
import { type StandingIntentPhase as standingIntent_StandingIntentPhase, type StandingPresencePhase as standingIntent_StandingPresencePhase, classifyStandingIntent as standingIntent_classifyStandingIntent, standingIntentSuppliesEvidence as standingIntent_standingIntentSuppliesEvidence, cachedStandingIntentsCurrent as standingIntent_cachedStandingIntentsCurrent, lawDeadlineEndsAnActiveIntent as standingIntent_lawDeadlineEndsAnActiveIntent, lawPausedOrClosedSuppliesNoEvidence as standingIntent_lawPausedOrClosedSuppliesNoEvidence, learnedIntentDays as standingIntent_learnedIntentDays, learnedIntentMayProject as standingIntent_learnedIntentMayProject, standingIntentBlocksLearnedCopy as standingIntent_standingIntentBlocksLearnedCopy, lawBlockingRecordPreventsLearnedProjection as standingIntent_lawBlockingRecordPreventsLearnedProjection, lawOnlyExpiredRecordLetsLearnedCopyThrough as standingIntent_lawOnlyExpiredRecordLetsLearnedCopyThrough, lawExpiredActiveRowStopsSuperseding as standingIntent_lawExpiredActiveRowStopsSuperseding, knownWantCategory as standingIntent_knownWantCategory, lawKnownWantWithoutRelabelKeepsItsCategory as standingIntent_lawKnownWantWithoutRelabelKeepsItsCategory, lawKnownWantUsesEffectiveCategory as standingIntent_lawKnownWantUsesEffectiveCategory, standingIntentFacetEvidence as standingIntent_standingIntentFacetEvidence, standingPresencePhase as standingIntent_standingPresencePhase, lawEndedPresenceDoesNotContribute as standingIntent_lawEndedPresenceDoesNotContribute, lawStartingTripChangesEvidence as standingIntent_lawStartingTripChangesEvidence, canQueueEngineOpportunity as standingIntent_canQueueEngineOpportunity, standingIntentRecheckDue as standingIntent_standingIntentRecheckDue, lawUnchangedEvidenceDoesNotRecheck as standingIntent_lawUnchangedEvidenceDoesNotRecheck, standingIntentCandidateInScope as standingIntent_standingIntentCandidateInScope, renewalAskDays as standingIntent_renewalAskDays, renewalRetryMs as standingIntent_renewalRetryMs, standingRenewalAskDue as standingIntent_standingRenewalAskDue, lawOneRenewalAskPerDeadline as standingIntent_lawOneRenewalAskPerDeadline, lawNoRenewalAskEarly as standingIntent_lawNoRenewalAskEarly, lawPausedOrClosedIsNotAsked as standingIntent_lawPausedOrClosedIsNotAsked, lawRefusedAskWaitsADay as standingIntent_lawRefusedAskWaitsADay } from "./standingIntent.ts";
import { type UtilityTerm as pairValue_UtilityTerm, type PairSide as pairValue_PairSide, type PairRules as pairValue_PairRules } from "./pairValue.ts";

/** Story: Meet a cofounder as an equal / A stated must-have is a hard rule for both cofounders (spec/cofounderIntent.md) */
export type CofounderRole = "TechnicalCofounder" | "CareerCofounder" | "ProductDesignCofounder" | "GtmOpsCofounder" | "BothRoles" | "RoleUnstated";
/** Story: Meet a cofounder as an equal / A stated must-have is a hard rule for both cofounders (spec/cofounderIntent.md) */
export type CofounderCommitment = "FullTimeNow" | "PartTimeNow" | "NightsAndWeekends" | "FullTimeLater" | "Exploring" | "CommitmentUnstated";
/** Story: Meet a cofounder as an equal / A stated must-have is a hard rule for both cofounders (spec/cofounderIntent.md) */
export type CofounderIdea = "HasIdea" | "OpenToIdea" | "IdeaEither" | "IdeaUnstated";
/** Story: Meet a cofounder as an equal / A stated must-have is a hard rule for both cofounders (spec/cofounderIntent.md) */
export type CofounderStage = "IdeaStage" | "PrototypeStage" | "LaunchedStage" | "RevenueStage" | "StageUnstated";
/** Story: Meet a cofounder as an equal / A stated must-have is a hard rule for both cofounders (spec/cofounderIntent.md) */
export type CofounderRisk = "BootstrappedRisk" | "VentureScaleRisk" | "EitherRisk" | "RiskUnstated";
/** Story: Meet a cofounder as an equal / A stated must-have is a hard rule for both cofounders (spec/cofounderIntent.md) */
export type CofounderImportance = "MustHave" | "Preference" | "DoNotMind";
/** Story: Meet a cofounder as an equal / A stated must-have is a hard rule for both cofounders (spec/cofounderIntent.md) */
export interface CofounderFacts { role: CofounderRole; roleImportance: CofounderImportance; commitment: CofounderCommitment; commitmentImportance: CofounderImportance; idea: CofounderIdea; ideaImportance: CofounderImportance; stage: CofounderStage; stageImportance: CofounderImportance; risk: CofounderRisk; riskImportance: CofounderImportance; remoteOk: boolean }
/** Story: Keep looking for a cofounder / A repeated statement preserves a live or paused goal (spec/cofounderIntent.md) */
export type CofounderIntentBlocksNewStandingIntentPhase = Extract<standingIntent_StandingIntentPhase, "IntentLive" | "IntentPaused">;

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/cofounderIntent.md","transitions":{},"guards":{},"schemas":{"CofounderRole":"Story: Meet a cofounder as an equal / A stated must-have is a hard rule for both cofounders","CofounderCommitment":"Story: Meet a cofounder as an equal / A stated must-have is a hard rule for both cofounders","CofounderIdea":"Story: Meet a cofounder as an equal / A stated must-have is a hard rule for both cofounders","CofounderStage":"Story: Meet a cofounder as an equal / A stated must-have is a hard rule for both cofounders","CofounderRisk":"Story: Meet a cofounder as an equal / A stated must-have is a hard rule for both cofounders","CofounderImportance":"Story: Meet a cofounder as an equal / A stated must-have is a hard rule for both cofounders","CofounderFacts":"Story: Meet a cofounder as an equal / A stated must-have is a hard rule for both cofounders","CofounderIntentBlocksNewStandingIntentPhase":"Story: Keep looking for a cofounder / A repeated statement preserves a live or paused goal"}};

/** Story: Keep looking for a cofounder / Save only the current member's own affirmative goal (spec/cofounderIntent.md) */
export const cofounderIntentObjective: string = "find a cofounder";
/** Story: Keep looking for a cofounder / Save only the current member's own affirmative goal (spec/cofounderIntent.md) */
export const cofounderIntentDetails: string = "cofounder:member-confirmed";
/** Story: Meet a cofounder as an equal / A stated must-have is a hard rule for both cofounders (spec/cofounderIntent.md) */
export const unstatedCofounderFacts: CofounderFacts = { role: "RoleUnstated", roleImportance: "DoNotMind", commitment: "CommitmentUnstated", commitmentImportance: "DoNotMind", idea: "IdeaUnstated", ideaImportance: "DoNotMind", stage: "StageUnstated", stageImportance: "DoNotMind", risk: "RiskUnstated", riskImportance: "DoNotMind", remoteOk: false };

/** Story: Keep looking for a cofounder / Save only the current member's own affirmative goal (spec/cofounderIntent.md) @throws {never} */
//@ pure
export function canSaveCofounderIntent(app: string, signedDirect: boolean, affirmative: boolean, currentAdultMember: boolean): boolean {
  return matchLane_laneOffered(app, "Cofounder") && signedDirect && affirmative && currentAdultMember;
}

/** Story: Keep looking for a cofounder / Save only the current member's own affirmative goal (spec/cofounderIntent.md) @throws {never} */
//@ pure
export function lawUnsignedTurnCannotSetCofounderIntent(app: string, affirmative: boolean, currentAdultMember: boolean): boolean {
  //@ ensures \result === true
  return !canSaveCofounderIntent(app, false, affirmative, currentAdultMember);
}

/** Story: Keep looking for a cofounder / Save only the current member's own affirmative goal (spec/cofounderIntent.md) @throws {never} */
//@ pure
export function lawCofounderIntentNeedsOwnAffirmation(app: string, signedDirect: boolean, currentAdultMember: boolean): boolean {
  //@ ensures \result === true
  return !canSaveCofounderIntent(app, signedDirect, false, currentAdultMember);
}

/** Story: Keep looking for a cofounder / A repeated statement preserves a live or paused goal (spec/cofounderIntent.md) @throws {never} */
//@ pure
export function cofounderIntentBlocksNew(phase: standingIntent_StandingIntentPhase): boolean {
  return phase === "IntentLive" || phase === "IntentPaused";
}

/** Story: Keep looking for a cofounder / A repeated statement preserves a live or paused goal (spec/cofounderIntent.md) @throws {never} */
//@ pure
export function lawClosedCofounderIntentCanBeReplaced(phase: standingIntent_StandingIntentPhase): boolean {
  //@ ensures \result === true
  return phase !== "IntentClosed" || !cofounderIntentBlocksNew(phase);
}

/** Story: Meet a cofounder as an equal / A stated must-have is a hard rule for both cofounders (spec/cofounderIntent.md) @throws {never} */
//@ pure
export function cofounderRoleWanted(mine: CofounderRole, theirs: CofounderRole): boolean {
  return theirs === "RoleUnstated" ? false : (mine === "BothRoles" || mine === "RoleUnstated" || theirs === "BothRoles" ? true : mine !== theirs);
}

/** Story: Meet a cofounder as an equal / A stated must-have is a hard rule for both cofounders (spec/cofounderIntent.md) @throws {never} */
//@ pure
export function cofounderCommitmentWanted(mine: CofounderCommitment, theirs: CofounderCommitment): boolean {
  return theirs !== "CommitmentUnstated" && (mine === "CommitmentUnstated" || theirs === mine);
}

/** Story: Meet a cofounder as an equal / A stated must-have is a hard rule for both cofounders (spec/cofounderIntent.md) @throws {never} */
//@ pure
export function cofounderIdeaWanted(mine: CofounderIdea, theirs: CofounderIdea): boolean {
  return theirs === "IdeaUnstated" ? false : (mine === "HasIdea" ? theirs !== "HasIdea" : (mine === "OpenToIdea" ? theirs !== "OpenToIdea" : true));
}

/** Story: Meet a cofounder as an equal / A stated must-have is a hard rule for both cofounders (spec/cofounderIntent.md) @throws {never} */
//@ pure
export function cofounderStageWanted(mine: CofounderStage, theirs: CofounderStage): boolean {
  return theirs !== "StageUnstated" && (mine === "StageUnstated" || theirs === mine);
}

/** Story: Meet a cofounder as an equal / A stated must-have is a hard rule for both cofounders (spec/cofounderIntent.md) @throws {never} */
//@ pure
export function cofounderRiskWanted(mine: CofounderRisk, theirs: CofounderRisk): boolean {
  return theirs === "RiskUnstated" ? false : (mine === "BootstrappedRisk" ? theirs !== "VentureScaleRisk" : (mine === "VentureScaleRisk" ? theirs !== "BootstrappedRisk" : true));
}

/** Story: Meet a cofounder as an equal / A stated must-have is a hard rule for both cofounders (spec/cofounderIntent.md) @throws {never} */
//@ pure
export function cofounderMustsMet(m: CofounderFacts, other: CofounderFacts): boolean {
  return (m.roleImportance !== "MustHave" || cofounderRoleWanted(m.role, other.role)) && (m.commitmentImportance !== "MustHave" || cofounderCommitmentWanted(m.commitment, other.commitment)) && (m.ideaImportance !== "MustHave" || cofounderIdeaWanted(m.idea, other.idea)) && (m.stageImportance !== "MustHave" || cofounderStageWanted(m.stage, other.stage)) && (m.riskImportance !== "MustHave" || cofounderRiskWanted(m.risk, other.risk));
}

/** Story: Meet a cofounder as an equal / A stated must-have is a hard rule for both cofounders (spec/cofounderIntent.md) @throws {never} */
//@ pure
export function cofounderFactsFit(left: CofounderFacts, right: CofounderFacts): boolean {
  return cofounderMustsMet(left, right) && cofounderMustsMet(right, left);
}

/** Story: Meet a cofounder as an equal / A stated must-have is a hard rule for both cofounders (spec/cofounderIntent.md) @throws {never} */
//@ pure
export function lawCofounderFitIsSymmetric(left: CofounderFacts, right: CofounderFacts): boolean {
  //@ ensures \result === true
  return cofounderFactsFit(left, right) === cofounderFactsFit(right, left);
}

/** Story: Meet a cofounder as an equal / A stated must-have is a hard rule for both cofounders (spec/cofounderIntent.md) @throws {never} */
//@ pure
export function lawSameRoleFailsARoleMustHave(left: CofounderFacts, right: CofounderFacts): boolean {
  //@ ensures \result === true
  return !(left.roleImportance === "MustHave" && left.role === right.role && left.role !== "BothRoles") || !cofounderFactsFit(left, right);
}

/** Story: Meet a cofounder as an equal / A stated must-have is a hard rule for both cofounders (spec/cofounderIntent.md) @throws {never} */
//@ pure
export function lawUnstatedNeverMeetsAMustHave(left: CofounderFacts, right: CofounderFacts): boolean {
  //@ ensures \result === true
  return !((left.roleImportance === "MustHave" && right.role === "RoleUnstated") || (left.commitmentImportance === "MustHave" && right.commitment === "CommitmentUnstated") || (left.ideaImportance === "MustHave" && right.idea === "IdeaUnstated") || (left.stageImportance === "MustHave" && right.stage === "StageUnstated") || (left.riskImportance === "MustHave" && right.risk === "RiskUnstated")) || !cofounderFactsFit(left, right);
}

/** Story: Meet a cofounder as an equal / A stated must-have is a hard rule for both cofounders (spec/cofounderIntent.md) @throws {never} */
//@ pure
export function lawPreferencesNeverRefuse(left: CofounderFacts, right: CofounderFacts): boolean {
  //@ ensures \result === true
  return !(left.roleImportance !== "MustHave" && left.commitmentImportance !== "MustHave" && left.ideaImportance !== "MustHave" && left.stageImportance !== "MustHave" && left.riskImportance !== "MustHave" && right.roleImportance !== "MustHave" && right.commitmentImportance !== "MustHave" && right.ideaImportance !== "MustHave" && right.stageImportance !== "MustHave" && right.riskImportance !== "MustHave") || cofounderFactsFit(left, right);
}
