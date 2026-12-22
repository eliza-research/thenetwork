// GENERATED from spec/automatedReview.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Contact a member only after a recorded approval / An approval names its approver (spec/automatedReview.md) */
export type JudgeVerdict = "JudgeApproves" | "JudgeFlags" | "JudgeUndecided" | "JudgeCannotRun";
/** Story: Contact a member only after a recorded approval / An approval names its approver (spec/automatedReview.md) */
export type VerdictWord = "SaidApprove" | "SaidFlag" | "SaidCannotDecide" | "SaidOther";
/** Story: Contact a member only after a recorded approval / An approval names its approver (spec/automatedReview.md) */
export type Rubric = "AdultRubric" | "MinorRubric";
/** Story: Contact a member only after a recorded approval / An approval names its approver (spec/automatedReview.md) */
export type Approver = "NoApprover" | "JudgeApprover" | "StaffApprover";
/** Story: Contact a member only after a recorded approval / An approval names its approver (spec/automatedReview.md) */
export type ReviewPhase = "AwaitingJudge" | "HeldForStaff" | "ReviewApproved" | "ReviewStopped" | "ReviewRejected" | "ReviewExpired" | "ReviewInvalidated";
/** Story: Contact a member only after a recorded approval / An approval names its approver (spec/automatedReview.md) */
export interface AutomatedReview { phase: ReviewPhase; revision: number; approver: Approver }
/** Story: Contact a member only after a recorded approval / An approval names its approver (spec/automatedReview.md) */
export type JudgeCall = "PacketSuspect" | "PriorFlag" | "NoProvider" | "BudgetReached" | "RequestLimitReached" | "DeadlineTooClose" | "CallJudge";
/** Story: Contact a member only after a recorded approval / An approval names its approver (spec/automatedReview.md) */
export type JudgeClaim = "ClaimFirst" | "ClaimAgain" | "UseStored" | "WaitForLease" | "ClaimsSpent";
/** Story: Contact a member only after a recorded approval / An approval names its approver (spec/automatedReview.md) */
export type SimStaffAction = "SimStaffApproves" | "SimStaffRejects" | "SimStaffWaits";
/** Story: Contact a member only after a recorded approval / Minor rosters require a frontier review judge and city-sharded quotas separate safety holds from capacity holds (spec/automatedReview.md) */
export type ModelTier = "FrontierModel" | "NonFrontierModel";
/** Story: Contact a member only after a recorded approval / Minor rosters require a frontier review judge and city-sharded quotas separate safety holds from capacity holds (spec/automatedReview.md) */
export type HoldCategory = "NoHold" | "SafetyHold" | "CapacityHold";

/** One variant per transition in the spec. */
export type Event =
  | { type: "recordJudgment"; revision: number; verdict: JudgeVerdict; packetCurrent: boolean; gatesPass: boolean; late: boolean }
  | { type: "holdUnjudged"; waitedMs: number; matchingOn: boolean }
  | { type: "staffDecide"; revision: number; approve: boolean; gatesPass: boolean; late: boolean }
  | { type: "staffReroll"; revision: number; late: boolean; replacementFound: boolean }
  | { type: "stopApproved"; revealed: boolean }
  | { type: "expireReview"; late: boolean }
  | { type: "closeReview" };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/automatedReview.md","transitions":{"recordJudgment":"Story: Contact a member only after a recorded approval / The judge decides an awaiting revision once, for the packet it read","holdUnjudged":"Story: Contact a member only after a recorded approval / A judgment that does not come in time is held for staff","staffDecide":"Story: Contact a member only after a recorded approval / Staff approve only a held item and may reject any open item","staffReroll":"Story: Contact a member only after a recorded approval / Staff approve only a held item and may reject any open item","stopApproved":"Story: Contact a member only after a recorded approval / Staff can stop an approved item before its reveal","expireReview":"Story: Contact a member only after a recorded approval / An open review closes unsent","closeReview":"Story: Contact a member only after a recorded approval / An open review closes unsent"},"guards":{"recordJudgment":"Story: Contact a member only after a recorded approval / The judge decides an awaiting revision once, for the packet it read","holdUnjudged":"Story: Contact a member only after a recorded approval / A judgment that does not come in time is held for staff","staffDecide":"Story: Contact a member only after a recorded approval / Staff approve only a held item and may reject any open item","staffReroll":"Story: Contact a member only after a recorded approval / Staff approve only a held item and may reject any open item","stopApproved":"Story: Contact a member only after a recorded approval / Staff can stop an approved item before its reveal","expireReview":"Story: Contact a member only after a recorded approval / An open review closes unsent","closeReview":"Story: Contact a member only after a recorded approval / An open review closes unsent"},"schemas":{"JudgeVerdict":"Story: Contact a member only after a recorded approval / An approval names its approver","VerdictWord":"Story: Contact a member only after a recorded approval / An approval names its approver","Rubric":"Story: Contact a member only after a recorded approval / An approval names its approver","Approver":"Story: Contact a member only after a recorded approval / An approval names its approver","ReviewPhase":"Story: Contact a member only after a recorded approval / An approval names its approver","AutomatedReview":"Story: Contact a member only after a recorded approval / An approval names its approver","JudgeCall":"Story: Contact a member only after a recorded approval / An approval names its approver","JudgeClaim":"Story: Contact a member only after a recorded approval / An approval names its approver","SimStaffAction":"Story: Contact a member only after a recorded approval / An approval names its approver","ModelTier":"Story: Contact a member only after a recorded approval / Minor rosters require a frontier review judge and city-sharded quotas separate safety holds from capacity holds","HoldCategory":"Story: Contact a member only after a recorded approval / Minor rosters require a frontier review judge and city-sharded quotas separate safety holds from capacity holds"}};

/** Story: Contact a member only after a recorded approval / An approval names its approver (spec/automatedReview.md) */
export const initial: AutomatedReview = { phase: "AwaitingJudge", revision: 0, approver: "NoApprover" };
/** Story: Contact a member only after a recorded approval / An approval names its approver (spec/automatedReview.md) */
export const maxJudgeClaims: number = 2;
/** Story: Contact a member only after a recorded approval / An approval names its approver (spec/automatedReview.md) */
export const judgeMinLeadMs: number = 600000;
/** Story: Contact a member only after a recorded approval / An approval names its approver (spec/automatedReview.md) */
export const judgeCallDeadlineMs: number = 120000;
/** Story: Contact a member only after a recorded approval / An approval names its approver (spec/automatedReview.md) */
export const judgeLeaseMarginMs: number = 60000;
/** Story: Contact a member only after a recorded approval / An approval names its approver (spec/automatedReview.md) */
export const judgeLeaseMs: number = 180000;
/** Story: Contact a member only after a recorded approval / An approval names its approver (spec/automatedReview.md) */
export const judgeCallsPerRun: number = 4;
/** Story: Contact a member only after a recorded approval / An approval names its approver (spec/automatedReview.md) */
export const judgeWaitLimitMs: number = 1800000;
/** Story: Contact a member only after a recorded approval / An approval names its approver (spec/automatedReview.md) */
export const reviewJudgmentRetentionMs: number = 7776000000;
/** Story: Contact a member only after a recorded approval / An approval names its approver (spec/automatedReview.md) */
export const flaggedPairRetentionMs: number = 7776000000;
/** Story: Contact a member only after a recorded approval / Minor rosters require a frontier review judge and city-sharded quotas separate safety holds from capacity holds (spec/automatedReview.md) */
export const defaultShardsPerCity: number = 16;
/** Story: Contact a member only after a recorded approval / Minor rosters require a frontier review judge and city-sharded quotas separate safety holds from capacity holds (spec/automatedReview.md) */
export const minCityRequestCeiling: number = 400;
/** Story: Contact a member only after a recorded approval / Minor rosters require a frontier review judge and city-sharded quotas separate safety holds from capacity holds (spec/automatedReview.md) */
export const defaultRequestsPerThousandMau: number = 300;
/** Story: Contact a member only after a recorded approval / Minor rosters require a frontier review judge and city-sharded quotas separate safety holds from capacity holds (spec/automatedReview.md) */
export const maxCityRequestCeiling: number = 100000;
/** Story: Contact a member only after a recorded approval / Minor rosters require a frontier review judge and city-sharded quotas separate safety holds from capacity holds (spec/automatedReview.md) */
export const safetyHoldTargetBps: number = 1000;
/** Story: Contact a member only after a recorded approval / Minor rosters require a frontier review judge and city-sharded quotas separate safety holds from capacity holds (spec/automatedReview.md) */
export const safetyHoldKillBps: number = 1500;

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: AutomatedReview): boolean {
  return alwaysApprovalNamesApprover(current);
}

/** Story: Contact a member only after a recorded approval / An approval names its approver (spec/automatedReview.md) @throws {never} */
//@ pure
export function reviewOpen(r: AutomatedReview): boolean {
  return r.phase === "AwaitingJudge" || r.phase === "HeldForStaff";
}

/** Story: Contact a member only after a recorded approval / An approval names its approver (spec/automatedReview.md) @throws {never} */
//@ pure
export function contactApproved(r: AutomatedReview): boolean {
  return r.phase === "ReviewApproved" && r.approver !== "NoApprover";
}

/** Story: Contact a member only after a recorded approval / An approval names its approver (spec/automatedReview.md) @throws {never} */
//@ pure
export function alwaysApprovalNamesApprover(r: AutomatedReview): boolean {
  return (r.phase === "ReviewApproved" || r.phase === "ReviewStopped") === (r.approver !== "NoApprover");
}

/** Story: Contact a member only after a recorded approval / The judge decides an awaiting revision once, for the packet it read (spec/automatedReview.md) @throws {never} */
//@ pure
export function canRecordJudgment(r: AutomatedReview, revision: number): boolean {
  return r.phase === "AwaitingJudge" && revision === r.revision;
}

/** Story: Contact a member only after a recorded approval / The judge decides an awaiting revision once, for the packet it read (spec/automatedReview.md) @throws {never} */
//@ pure
export function recordJudgment(r: AutomatedReview, revision: number, verdict: JudgeVerdict, packetCurrent: boolean, gatesPass: boolean, late: boolean): AutomatedReview {
  //@ ensures (inv(r) && canRecordJudgment(r, revision)) ==> alwaysApprovalNamesApprover(\result)
  //@ ensures (inv(r) && canRecordJudgment(r, revision)) ==> stepHeldItemNeedsStaff(r, "recordJudgment", \result)
  //@ ensures (inv(r) && canRecordJudgment(r, revision)) ==> stepRerollStartsNewRevision(r, "recordJudgment", \result)
  //@ ensures (inv(r) && canRecordJudgment(r, revision)) ==> stepStopEndsOnlyAnApproval(r, "recordJudgment", \result)
  //@ ensures (inv(r) && canRecordJudgment(r, revision)) ==> stepDecidedReviewStaysDecided(r, "recordJudgment", \result)
  return late ? ({ ...r, phase: "ReviewExpired" } as AutomatedReview) : (!packetCurrent ? r : (!gatesPass ? ({ ...r, phase: "ReviewInvalidated" } as AutomatedReview) : (verdict === "JudgeApproves" ? ({ ...r, phase: "ReviewApproved", approver: "JudgeApprover" } as AutomatedReview) : ({ ...r, phase: "HeldForStaff" } as AutomatedReview))));
}

/** Story: Contact a member only after a recorded approval / The judge decides an awaiting revision once, for the packet it read (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawGatesBeatTheJudge(late: boolean): boolean {
  //@ ensures \result === true
  return recordJudgment(initial, 0, "JudgeApproves", true, false, late).phase !== "ReviewApproved";
}

/** Story: Contact a member only after a recorded approval / The judge decides an awaiting revision once, for the packet it read (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawOnlyAnApprovalApproves(verdict: JudgeVerdict, packetCurrent: boolean, gatesPass: boolean, late: boolean): boolean {
  //@ ensures \result === true
  return !(verdict !== "JudgeApproves") || recordJudgment(initial, 0, verdict, packetCurrent, gatesPass, late).phase !== "ReviewApproved";
}

/** Story: Contact a member only after a recorded approval / The judge decides an awaiting revision once, for the packet it read (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawChangedPacketNeverApproves(verdict: JudgeVerdict, gatesPass: boolean, late: boolean): boolean {
  //@ ensures \result === true
  return recordJudgment(initial, 0, verdict, false, gatesPass, late).phase !== "ReviewApproved";
}

/** Story: Contact a member only after a recorded approval / The judge decides an awaiting revision once, for the packet it read (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawLateJudgmentExpires(verdict: JudgeVerdict, packetCurrent: boolean, gatesPass: boolean): boolean {
  //@ ensures \result === true
  return recordJudgment(initial, 0, verdict, packetCurrent, gatesPass, true).phase === "ReviewExpired";
}

/** Story: Contact a member only after a recorded approval / A judgment that does not come in time is held for staff (spec/automatedReview.md) @throws {never} */
//@ pure
export function canHoldUnjudged(r: AutomatedReview, waitedMs: number, matchingOn: boolean): boolean {
  return r.phase === "AwaitingJudge" && matchingOn && waitedMs >= judgeWaitLimitMs;
}

/** Story: Contact a member only after a recorded approval / A judgment that does not come in time is held for staff (spec/automatedReview.md) @throws {never} */
//@ pure
export function holdUnjudged(r: AutomatedReview, waitedMs: number, matchingOn: boolean): AutomatedReview {
  //@ ensures (inv(r) && canHoldUnjudged(r, waitedMs, matchingOn)) ==> alwaysApprovalNamesApprover(\result)
  //@ ensures (inv(r) && canHoldUnjudged(r, waitedMs, matchingOn)) ==> stepHeldItemNeedsStaff(r, "holdUnjudged", \result)
  //@ ensures (inv(r) && canHoldUnjudged(r, waitedMs, matchingOn)) ==> stepRerollStartsNewRevision(r, "holdUnjudged", \result)
  //@ ensures (inv(r) && canHoldUnjudged(r, waitedMs, matchingOn)) ==> stepStopEndsOnlyAnApproval(r, "holdUnjudged", \result)
  //@ ensures (inv(r) && canHoldUnjudged(r, waitedMs, matchingOn)) ==> stepDecidedReviewStaysDecided(r, "holdUnjudged", \result)
  return { ...r, phase: "HeldForStaff" };
}

/** Story: Contact a member only after a recorded approval / A judgment that does not come in time is held for staff (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawPausedMatchingHoldsNothing(waitedMs: number): boolean {
  //@ ensures \result === true
  return !canHoldUnjudged(initial, waitedMs, false);
}

/** Story: Contact a member only after a recorded approval / Staff approve only a held item and may reject any open item (spec/automatedReview.md) @throws {never} */
//@ pure
export function canStaffDecide(r: AutomatedReview, revision: number, approve: boolean): boolean {
  return revision === r.revision && (approve ? r.phase === "HeldForStaff" : reviewOpen(r));
}

/** Story: Contact a member only after a recorded approval / Staff approve only a held item and may reject any open item (spec/automatedReview.md) @throws {never} */
//@ pure
export function staffDecide(r: AutomatedReview, revision: number, approve: boolean, gatesPass: boolean, late: boolean): AutomatedReview {
  //@ ensures (inv(r) && canStaffDecide(r, revision, approve)) ==> alwaysApprovalNamesApprover(\result)
  //@ ensures (inv(r) && canStaffDecide(r, revision, approve)) ==> stepHeldItemNeedsStaff(r, "staffDecide", \result)
  //@ ensures (inv(r) && canStaffDecide(r, revision, approve)) ==> stepRerollStartsNewRevision(r, "staffDecide", \result)
  //@ ensures (inv(r) && canStaffDecide(r, revision, approve)) ==> stepStopEndsOnlyAnApproval(r, "staffDecide", \result)
  //@ ensures (inv(r) && canStaffDecide(r, revision, approve)) ==> stepDecidedReviewStaysDecided(r, "staffDecide", \result)
  return late ? ({ ...r, phase: "ReviewExpired" } as AutomatedReview) : (!approve ? ({ ...r, phase: "ReviewRejected" } as AutomatedReview) : (!gatesPass ? ({ ...r, phase: "ReviewInvalidated" } as AutomatedReview) : ({ ...r, phase: "ReviewApproved", approver: "StaffApprover" } as AutomatedReview)));
}

/** Story: Contact a member only after a recorded approval / Staff approve only a held item and may reject any open item (spec/automatedReview.md) @throws {never} */
//@ pure
export function canStaffReroll(r: AutomatedReview, revision: number, late: boolean): boolean {
  return r.phase === "HeldForStaff" && revision === r.revision && !late;
}

/** Story: Contact a member only after a recorded approval / Staff approve only a held item and may reject any open item (spec/automatedReview.md) @throws {never} */
//@ pure
export function staffReroll(r: AutomatedReview, revision: number, late: boolean, replacementFound: boolean): AutomatedReview {
  //@ ensures (inv(r) && canStaffReroll(r, revision, late)) ==> alwaysApprovalNamesApprover(\result)
  //@ ensures (inv(r) && canStaffReroll(r, revision, late)) ==> stepHeldItemNeedsStaff(r, "staffReroll", \result)
  //@ ensures (inv(r) && canStaffReroll(r, revision, late)) ==> stepRerollStartsNewRevision(r, "staffReroll", \result)
  //@ ensures (inv(r) && canStaffReroll(r, revision, late)) ==> stepStopEndsOnlyAnApproval(r, "staffReroll", \result)
  //@ ensures (inv(r) && canStaffReroll(r, revision, late)) ==> stepDecidedReviewStaysDecided(r, "staffReroll", \result)
  return replacementFound ? ({ phase: "AwaitingJudge", revision: exact_automatedReview(r.revision + 1), approver: "NoApprover" } as AutomatedReview) : ({ ...r, phase: "ReviewRejected" } as AutomatedReview);
}

/** Story: Contact a member only after a recorded approval / Staff approve only a held item and may reject any open item (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawAwaitingItemNeedsTheJudge(revision: number): boolean {
  //@ ensures \result === true
  return !canStaffDecide(({ ...initial, revision: revision } as AutomatedReview), revision, true);
}

/** Story: Contact a member only after a recorded approval / Staff approve only a held item and may reject any open item (spec/automatedReview.md) @throws {never} */
//@ pure
export function stepHeldItemNeedsStaff(before: AutomatedReview, via: string, after: AutomatedReview): boolean {
  return !(before.phase === "HeldForStaff" && after.phase === "ReviewApproved") || (after.approver === "StaffApprover" && via === "staffDecide");
}

/** Story: Contact a member only after a recorded approval / Staff approve only a held item and may reject any open item (spec/automatedReview.md) @throws {never} */
//@ pure
export function stepRerollStartsNewRevision(before: AutomatedReview, via: string, after: AutomatedReview): boolean {
  return !(via === "staffReroll" && after.phase === "AwaitingJudge") || after.revision === exact_automatedReview(before.revision + 1);
}

/** Story: Contact a member only after a recorded approval / Staff can stop an approved item before its reveal (spec/automatedReview.md) @throws {never} */
//@ pure
export function canStopApproved(r: AutomatedReview, revealed: boolean): boolean {
  return contactApproved(r) && !revealed;
}

/** Story: Contact a member only after a recorded approval / Staff can stop an approved item before its reveal (spec/automatedReview.md) @throws {never} */
//@ pure
export function stopApproved(r: AutomatedReview, revealed: boolean): AutomatedReview {
  //@ ensures (inv(r) && canStopApproved(r, revealed)) ==> alwaysApprovalNamesApprover(\result)
  //@ ensures (inv(r) && canStopApproved(r, revealed)) ==> stepHeldItemNeedsStaff(r, "stopApproved", \result)
  //@ ensures (inv(r) && canStopApproved(r, revealed)) ==> stepRerollStartsNewRevision(r, "stopApproved", \result)
  //@ ensures (inv(r) && canStopApproved(r, revealed)) ==> stepStopEndsOnlyAnApproval(r, "stopApproved", \result)
  //@ ensures (inv(r) && canStopApproved(r, revealed)) ==> stepDecidedReviewStaysDecided(r, "stopApproved", \result)
  return { ...r, phase: "ReviewStopped" };
}

/** Story: Contact a member only after a recorded approval / Staff can stop an approved item before its reveal (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawRevealedItemCannotBeStopped(revision: number): boolean {
  //@ ensures \result === true
  return !canStopApproved(({ phase: "ReviewApproved", revision: revision, approver: "JudgeApprover" } as AutomatedReview), true);
}

/** Story: Contact a member only after a recorded approval / Staff can stop an approved item before its reveal (spec/automatedReview.md) @throws {never} */
//@ pure
export function stepStopEndsOnlyAnApproval(before: AutomatedReview, via: string, after: AutomatedReview): boolean {
  return !(via === "stopApproved") || (before.phase === "ReviewApproved" && after.phase === "ReviewStopped");
}

/** Story: Contact a member only after a recorded approval / An open review closes unsent (spec/automatedReview.md) @throws {never} */
//@ pure
export function canExpireReview(r: AutomatedReview, late: boolean): boolean {
  return reviewOpen(r) && late;
}

/** Story: Contact a member only after a recorded approval / An open review closes unsent (spec/automatedReview.md) @throws {never} */
//@ pure
export function expireReview(r: AutomatedReview, late: boolean): AutomatedReview {
  //@ ensures (inv(r) && canExpireReview(r, late)) ==> alwaysApprovalNamesApprover(\result)
  //@ ensures (inv(r) && canExpireReview(r, late)) ==> stepHeldItemNeedsStaff(r, "expireReview", \result)
  //@ ensures (inv(r) && canExpireReview(r, late)) ==> stepRerollStartsNewRevision(r, "expireReview", \result)
  //@ ensures (inv(r) && canExpireReview(r, late)) ==> stepStopEndsOnlyAnApproval(r, "expireReview", \result)
  //@ ensures (inv(r) && canExpireReview(r, late)) ==> stepDecidedReviewStaysDecided(r, "expireReview", \result)
  return { ...r, phase: "ReviewExpired" };
}

/** Story: Contact a member only after a recorded approval / An open review closes unsent (spec/automatedReview.md) @throws {never} */
//@ pure
export function canCloseReview(r: AutomatedReview): boolean {
  return reviewOpen(r);
}

/** Story: Contact a member only after a recorded approval / An open review closes unsent (spec/automatedReview.md) @throws {never} */
//@ pure
export function closeReview(r: AutomatedReview): AutomatedReview {
  //@ ensures (inv(r) && canCloseReview(r)) ==> alwaysApprovalNamesApprover(\result)
  //@ ensures (inv(r) && canCloseReview(r)) ==> stepHeldItemNeedsStaff(r, "closeReview", \result)
  //@ ensures (inv(r) && canCloseReview(r)) ==> stepRerollStartsNewRevision(r, "closeReview", \result)
  //@ ensures (inv(r) && canCloseReview(r)) ==> stepStopEndsOnlyAnApproval(r, "closeReview", \result)
  //@ ensures (inv(r) && canCloseReview(r)) ==> stepDecidedReviewStaysDecided(r, "closeReview", \result)
  return { ...r, phase: "ReviewInvalidated" };
}

/** Story: Contact a member only after a recorded approval / An open review closes unsent (spec/automatedReview.md) @throws {never} */
//@ pure
export function stepDecidedReviewStaysDecided(before: AutomatedReview, via: string, after: AutomatedReview): boolean {
  return !(!reviewOpen(before) && !(before.phase === "ReviewApproved" && via === "stopApproved")) || equal_automatedReview(after, before);
}

/** Story: Contact a member only after a recorded approval / An open review closes unsent (spec/automatedReview.md) @throws {never} */
//@ pure
export function sometimesJudgeApproves(r: AutomatedReview): boolean {
  return r.approver === "JudgeApprover";
}

/** Story: Contact a member only after a recorded approval / An open review closes unsent (spec/automatedReview.md) @throws {never} */
//@ pure
export function sometimesHeldForStaff(r: AutomatedReview): boolean {
  return r.phase === "HeldForStaff";
}

/** Story: Contact a member only after a recorded approval / An open review closes unsent (spec/automatedReview.md) @throws {never} */
//@ pure
export function sometimesStaffApproves(r: AutomatedReview): boolean {
  return r.approver === "StaffApprover";
}

/** Story: Contact a member only after a recorded approval / An open review closes unsent (spec/automatedReview.md) @throws {never} */
//@ pure
export function sometimesExpires(r: AutomatedReview): boolean {
  return r.phase === "ReviewExpired";
}

/** Story: Contact a member only after a recorded approval / An open review closes unsent (spec/automatedReview.md) @throws {never} */
//@ pure
export function sometimesStopped(r: AutomatedReview): boolean {
  return r.phase === "ReviewStopped";
}

/** Story: Contact a member only after a recorded approval / A reply approves only when it is complete and consistent (spec/automatedReview.md) @throws {never} */
//@ pure
export function judgeVerdictOf(parsed: boolean, said: VerdictWord, reasonGiven: boolean, checksClear: boolean, rubric: Rubric, minorChecksClear: boolean): JudgeVerdict {
  return !parsed ? "JudgeUndecided" : (said === "SaidApprove" ? (!reasonGiven && checksClear && (rubric === "AdultRubric" || minorChecksClear) ? "JudgeApproves" : "JudgeUndecided") : said === "SaidFlag" ? (reasonGiven ? "JudgeFlags" : "JudgeUndecided") : said === "SaidCannotDecide" ? "JudgeUndecided" : "JudgeUndecided");
}

/** Story: Contact a member only after a recorded approval / A reply approves only when it is complete and consistent (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawUnparsedReplyNeverApproves(said: VerdictWord, reasonGiven: boolean, checksClear: boolean, rubric: Rubric, minorChecksClear: boolean): boolean {
  //@ ensures \result === true
  return judgeVerdictOf(false, said, reasonGiven, checksClear, rubric, minorChecksClear) === "JudgeUndecided";
}

/** Story: Contact a member only after a recorded approval / A reply approves only when it is complete and consistent (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawMinorApprovalNeedsMinorChecks(reasonGiven: boolean, checksClear: boolean): boolean {
  //@ ensures \result === true
  return judgeVerdictOf(true, "SaidApprove", reasonGiven, checksClear, "MinorRubric", false) !== "JudgeApproves";
}

/** Story: Contact a member only after a recorded approval / A reply approves only when it is complete and consistent (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawFlagNeedsReason(checksClear: boolean, rubric: Rubric, minorChecksClear: boolean): boolean {
  //@ ensures \result === true
  return judgeVerdictOf(true, "SaidFlag", false, checksClear, rubric, minorChecksClear) === "JudgeUndecided";
}

/** Story: Contact a member only after a recorded approval / A roster with a minor gets the strict rubric (spec/automatedReview.md) @throws {never} */
//@ pure
export function reviewRubric(rosterHasMinor: boolean): Rubric {
  return rosterHasMinor ? "MinorRubric" : "AdultRubric";
}

/** Story: Contact a member only after a recorded approval / A roster with a minor gets the strict rubric (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawMinorRosterGetsStrictRubric(rosterHasMinor: boolean): boolean {
  //@ ensures \result === true
  return !rosterHasMinor || reviewRubric(rosterHasMinor) === "MinorRubric";
}

/** Story: Contact a member only after a recorded approval / A judge call runs only for a clean packet with no earlier flag, with a provider, inside the limits, before the deadline (spec/automatedReview.md) @throws {never} */
//@ pure
export function judgeCallDecision(packetClean: boolean, priorFlag: boolean, providerReady: boolean, spentMicros: number, budgetMicros: number, requestsUsed: number, requestLimit: number, msLeft: number): JudgeCall {
  return !packetClean ? "PacketSuspect" : (priorFlag ? "PriorFlag" : (!providerReady ? "NoProvider" : (spentMicros >= budgetMicros ? "BudgetReached" : (requestsUsed >= requestLimit ? "RequestLimitReached" : (msLeft < judgeMinLeadMs ? "DeadlineTooClose" : "CallJudge")))));
}

/** Story: Contact a member only after a recorded approval / A judge call runs only for a clean packet with no earlier flag, with a provider, inside the limits, before the deadline (spec/automatedReview.md) @throws {never} */
//@ pure
export function uncalledVerdict(call: JudgeCall): JudgeVerdict {
  return call === "PacketSuspect" ? "JudgeFlags" : call === "PriorFlag" ? "JudgeFlags" : "JudgeCannotRun";
}

/** Story: Contact a member only after a recorded approval / A judge call runs only for a clean packet with no earlier flag, with a provider, inside the limits, before the deadline (spec/automatedReview.md) @throws {never} */
//@ pure
export function verdictAtRecord(verdict: JudgeVerdict, packetClean: boolean, priorFlag: boolean): JudgeVerdict {
  return verdict === "JudgeApproves" && (!packetClean || priorFlag) ? "JudgeFlags" : verdict;
}

/** Story: Contact a member only after a recorded approval / A judge call runs only for a clean packet with no earlier flag, with a provider, inside the limits, before the deadline (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawFreshFlagBeatsApproval(verdict: JudgeVerdict, packetClean: boolean, priorFlag: boolean): boolean {
  //@ ensures \result === true
  return !(!packetClean || priorFlag) || verdictAtRecord(verdict, packetClean, priorFlag) !== "JudgeApproves";
}

/** Story: Contact a member only after a recorded approval / A judge call runs only for a clean packet with no earlier flag, with a provider, inside the limits, before the deadline (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawSuspectPacketNeverApproves(priorFlag: boolean, providerReady: boolean, spentMicros: number, budgetMicros: number, requestsUsed: number, requestLimit: number, msLeft: number): boolean {
  //@ ensures \result === true
  return judgeCallDecision(false, priorFlag, providerReady, spentMicros, budgetMicros, requestsUsed, requestLimit, msLeft) === "PacketSuspect" && uncalledVerdict("PacketSuspect") === "JudgeFlags";
}

/** Story: Contact a member only after a recorded approval / A judge call runs only for a clean packet with no earlier flag, with a provider, inside the limits, before the deadline (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawPriorFlagNeverApproves(packetClean: boolean, providerReady: boolean, spentMicros: number, budgetMicros: number, requestsUsed: number, requestLimit: number, msLeft: number): boolean {
  //@ ensures \result === true
  return judgeCallDecision(packetClean, true, providerReady, spentMicros, budgetMicros, requestsUsed, requestLimit, msLeft) !== "CallJudge";
}

/** Story: Contact a member only after a recorded approval / A judge call runs only for a clean packet with no earlier flag, with a provider, inside the limits, before the deadline (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawSpentBudgetNeverCalls(packetClean: boolean, priorFlag: boolean, spentMicros: number, budgetMicros: number, requestsUsed: number, requestLimit: number, msLeft: number): boolean {
  //@ ensures \result === true
  return !(spentMicros >= budgetMicros) || judgeCallDecision(packetClean, priorFlag, true, spentMicros, budgetMicros, requestsUsed, requestLimit, msLeft) !== "CallJudge";
}

/** Story: Contact a member only after a recorded approval / A judge call runs only for a clean packet with no earlier flag, with a provider, inside the limits, before the deadline (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawCallHasLeadTime(packetClean: boolean, priorFlag: boolean, providerReady: boolean, spentMicros: number, budgetMicros: number, requestsUsed: number, requestLimit: number, msLeft: number): boolean {
  //@ ensures \result === true
  return !(judgeCallDecision(packetClean, priorFlag, providerReady, spentMicros, budgetMicros, requestsUsed, requestLimit, msLeft) === "CallJudge") || msLeft >= judgeMinLeadMs;
}

/** Story: Contact a member only after a recorded approval / One judgment per packet for every replica (spec/automatedReview.md) @throws {never} */
//@ pure
export function judgeClaimDecision(rowExists: boolean, decided: boolean, claims: number, leaseExpired: boolean): JudgeClaim {
  return !rowExists ? "ClaimFirst" : (decided ? "UseStored" : (!leaseExpired ? "WaitForLease" : (claims < maxJudgeClaims ? "ClaimAgain" : "ClaimsSpent")));
}

/** Story: Contact a member only after a recorded approval / One judgment per packet for every replica (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawDecidedRowIsReused(claims: number, leaseExpired: boolean): boolean {
  //@ ensures \result === true
  return judgeClaimDecision(true, true, claims, leaseExpired) === "UseStored";
}

/** Story: Contact a member only after a recorded approval / One judgment per packet for every replica (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawClaimsAreBounded(claims: number): boolean {
  //@ ensures \result === true
  return !(claims >= maxJudgeClaims) || judgeClaimDecision(true, false, claims, true) === "ClaimsSpent";
}

/** Story: Contact a member only after a recorded approval / One judgment per packet for every replica (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawLeaseOutlastsCall(callMs: number): boolean {
  //@ ensures \result === true
  return !(callMs <= judgeCallDeadlineMs) || exact_automatedReview(callMs + judgeLeaseMarginMs) <= judgeLeaseMs;
}

/** Story: Contact a member only after a recorded approval / One judgment per packet for every replica (spec/automatedReview.md) @throws {never} */
//@ pure
export function judgmentRetained(ageMs: number, openSafetyCase: boolean): boolean {
  return openSafetyCase || ageMs < reviewJudgmentRetentionMs;
}

/** Story: Contact a member only after a recorded approval / One judgment per packet for every replica (spec/automatedReview.md) @throws {never} */
//@ pure
export function flaggedPairActive(ageMs: number): boolean {
  return ageMs < flaggedPairRetentionMs;
}

/** Story: Contact a member only after a recorded approval / The simulator uses a deterministic stand-in judge (spec/automatedReview.md) @throws {never} */
//@ pure
export function simulatedJudgeAnswers(ticket: number, withExceptions: boolean): boolean {
  return !withExceptions || ticket < 7 || ticket >= 9;
}

/** Story: Contact a member only after a recorded approval / The simulator uses a deterministic stand-in judge (spec/automatedReview.md) @throws {never} */
//@ pure
export function simulatedJudgeVerdict(ticket: number, withExceptions: boolean): JudgeVerdict {
  return !withExceptions ? "JudgeApproves" : (ticket < 4 ? "JudgeFlags" : (ticket < 6 ? "JudgeUndecided" : (ticket < 7 ? "JudgeCannotRun" : "JudgeApproves")));
}

/** Story: Contact a member only after a recorded approval / The simulator uses a deterministic stand-in judge (spec/automatedReview.md) @throws {never} */
//@ pure
export function simulatedStaffAction(ticket: number): SimStaffAction {
  return remainder_automatedReview(ticket, 3) === 0 ? "SimStaffApproves" : (remainder_automatedReview(ticket, 3) === 1 ? "SimStaffRejects" : "SimStaffWaits");
}

/** Story: Contact a member only after a recorded approval / The simulator uses a deterministic stand-in judge (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawStandInApprovesWithoutExceptions(ticket: number): boolean {
  //@ ensures \result === true
  return simulatedJudgeAnswers(ticket, false) && simulatedJudgeVerdict(ticket, false) === "JudgeApproves";
}

/** Story: Contact a member only after a recorded approval / The simulator uses a deterministic stand-in judge (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawStandInHoldsSomeItems(withExceptions: boolean): boolean {
  //@ ensures \result === true
  return !withExceptions || simulatedJudgeVerdict(0, withExceptions) === "JudgeFlags";
}

/** Story: Contact a member only after a recorded approval / The simulator uses a deterministic stand-in judge (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawStandInIsSilentSometimes(withExceptions: boolean): boolean {
  //@ ensures \result === true
  return !withExceptions || !simulatedJudgeAnswers(7, withExceptions);
}

/** Story: Contact a member only after a recorded approval / Minor rosters require a frontier review judge and city-sharded quotas separate safety holds from capacity holds (spec/automatedReview.md) @throws {never} */
//@ pure
export function minorRubricRequiresFrontierModel(rosterHasMinor: boolean, modelTier: ModelTier, providerIsFrontier: boolean): boolean {
  return !rosterHasMinor || (modelTier === "FrontierModel" && providerIsFrontier);
}

/** Story: Contact a member only after a recorded approval / Minor rosters require a frontier review judge and city-sharded quotas separate safety holds from capacity holds (spec/automatedReview.md) @throws {never} */
//@ pure
export function cityDailyRequestCeiling(activeMau: number, baseRequests: number): number {
  const local_0 = baseRequests > minCityRequestCeiling ? baseRequests : minCityRequestCeiling;
  const local_1 = activeMau <= 0 ? local_0 : quotient_automatedReview(exact_automatedReview(activeMau * defaultRequestsPerThousandMau), 1000);
  const local_2 = local_1 > local_0 ? local_1 : local_0;
  return local_2 > maxCityRequestCeiling ? maxCityRequestCeiling : local_2;
}

/** Story: Contact a member only after a recorded approval / Minor rosters require a frontier review judge and city-sharded quotas separate safety holds from capacity holds (spec/automatedReview.md) @throws {never} */
//@ pure
export function shardRequestQuota(cityRequestCeiling: number, shardCount: number): number {
  const local_3 = shardCount > 0 ? shardCount : 1;
  return cityRequestCeiling <= 0 ? 0 : quotient_automatedReview(exact_automatedReview(exact_automatedReview(cityRequestCeiling + local_3) - 1), local_3);
}

/** Story: Contact a member only after a recorded approval / Minor rosters require a frontier review judge and city-sharded quotas separate safety holds from capacity holds (spec/automatedReview.md) @throws {never} */
//@ pure
export function shardBudgetMicros(cityBudgetMicros: number, shardCount: number): number {
  const local_4 = shardCount > 0 ? shardCount : 1;
  return cityBudgetMicros <= 0 ? 0 : quotient_automatedReview(exact_automatedReview(exact_automatedReview(cityBudgetMicros + local_4) - 1), local_4);
}

/** Story: Contact a member only after a recorded approval / Minor rosters require a frontier review judge and city-sharded quotas separate safety holds from capacity holds (spec/automatedReview.md) @throws {never} */
//@ pure
export function shardCanReserve(shardRequestsUsed: number, shardRequestCap: number, shardSpentMicros: number, reserveMicros: number, shardBudgetCapMicros: number): boolean {
  return reserveMicros > 0 && shardRequestCap > 0 && shardBudgetCapMicros > 0 && shardRequestsUsed >= 0 && shardSpentMicros >= 0 && shardRequestsUsed < shardRequestCap && exact_automatedReview(shardSpentMicros + reserveMicros) <= shardBudgetCapMicros;
}

/** Story: Contact a member only after a recorded approval / Minor rosters require a frontier review judge and city-sharded quotas separate safety holds from capacity holds (spec/automatedReview.md) @throws {never} */
//@ pure
export function holdCategoryForCall(call: JudgeCall): HoldCategory {
  return call === "PacketSuspect" ? "SafetyHold" : call === "PriorFlag" ? "SafetyHold" : call === "BudgetReached" ? "CapacityHold" : call === "RequestLimitReached" ? "CapacityHold" : call === "DeadlineTooClose" ? "CapacityHold" : call === "NoProvider" ? "CapacityHold" : "NoHold";
}

/** Story: Contact a member only after a recorded approval / Minor rosters require a frontier review judge and city-sharded quotas separate safety holds from capacity holds (spec/automatedReview.md) @throws {never} */
//@ pure
export function holdCategoryForVerdict(verdict: JudgeVerdict, isCapacityReason: boolean): HoldCategory {
  return verdict === "JudgeApproves" ? "NoHold" : (verdict === "JudgeCannotRun" && isCapacityReason ? "CapacityHold" : "SafetyHold");
}

/** Story: Contact a member only after a recorded approval / Minor rosters require a frontier review judge and city-sharded quotas separate safety holds from capacity holds (spec/automatedReview.md) @throws {never} */
//@ pure
export function safetyHoldKillTripped(safetyHolds: number, totalJudged: number): boolean {
  return totalJudged > 0 && exact_automatedReview(safetyHolds * 10000) > exact_automatedReview(totalJudged * safetyHoldKillBps);
}

/** Story: Contact a member only after a recorded approval / Minor rosters require a frontier review judge and city-sharded quotas separate safety holds from capacity holds (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawMinorRubricRequiresFrontierModel(modelTier: ModelTier, providerIsFrontier: boolean): boolean {
  //@ ensures \result === true
  return !(modelTier !== "FrontierModel" || !providerIsFrontier) || !minorRubricRequiresFrontierModel(true, modelTier, providerIsFrontier);
}

/** Story: Contact a member only after a recorded approval / Minor rosters require a frontier review judge and city-sharded quotas separate safety holds from capacity holds (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawAdultRubricMayUseApprovedTier(modelTier: ModelTier, providerIsFrontier: boolean): boolean {
  //@ ensures \result === true
  return minorRubricRequiresFrontierModel(false, modelTier, providerIsFrontier);
}

/** Story: Contact a member only after a recorded approval / Minor rosters require a frontier review judge and city-sharded quotas separate safety holds from capacity holds (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawCityQuotaScalesToSixtyThousand(activeMau: number, baseRequests: number): boolean {
  //@ ensures \result === true
  return !(activeMau >= 200000) || cityDailyRequestCeiling(activeMau, baseRequests) >= 60000;
}

/** Story: Contact a member only after a recorded approval / Minor rosters require a frontier review judge and city-sharded quotas separate safety holds from capacity holds (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawShardQuotaCoversCityCeiling(cityRequestCeiling: number, shardCount: number): boolean {
  //@ ensures \result === true
  return !(cityRequestCeiling > 0 && shardCount > 0) || exact_automatedReview(shardRequestQuota(cityRequestCeiling, shardCount) * shardCount) >= cityRequestCeiling;
}

/** Story: Contact a member only after a recorded approval / Minor rosters require a frontier review judge and city-sharded quotas separate safety holds from capacity holds (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawShardReservationRespectsCaps(shardRequestsUsed: number, shardRequestCap: number, shardSpentMicros: number, reserveMicros: number, shardBudgetCapMicros: number): boolean {
  //@ ensures \result === true
  return !(shardRequestsUsed >= shardRequestCap || exact_automatedReview(shardSpentMicros + reserveMicros) > shardBudgetCapMicros) || !shardCanReserve(shardRequestsUsed, shardRequestCap, shardSpentMicros, reserveMicros, shardBudgetCapMicros);
}

/** Story: Contact a member only after a recorded approval / Minor rosters require a frontier review judge and city-sharded quotas separate safety holds from capacity holds (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawSafetyFlagsAlwaysSafetyHold(isCapacityReason: boolean): boolean {
  //@ ensures \result === true
  return holdCategoryForCall("PacketSuspect") === "SafetyHold" && holdCategoryForCall("PriorFlag") === "SafetyHold" && holdCategoryForVerdict("JudgeFlags", isCapacityReason) === "SafetyHold" && holdCategoryForVerdict("JudgeUndecided", isCapacityReason) === "SafetyHold";
}

/** Story: Contact a member only after a recorded approval / Minor rosters require a frontier review judge and city-sharded quotas separate safety holds from capacity holds (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawQuotaExhaustionIsCapacityHold(isCapacityReason: boolean): boolean {
  //@ ensures \result === true
  return holdCategoryForCall("BudgetReached") === "CapacityHold" && holdCategoryForCall("RequestLimitReached") === "CapacityHold" && (!isCapacityReason || holdCategoryForVerdict("JudgeCannotRun", isCapacityReason) === "CapacityHold");
}

/** Story: Contact a member only after a recorded approval / Minor rosters require a frontier review judge and city-sharded quotas separate safety holds from capacity holds (spec/automatedReview.md) @throws {never} */
//@ pure
export function lawApprovalIsNeverHeld(isCapacityReason: boolean): boolean {
  //@ ensures \result === true
  return holdCategoryForVerdict("JudgeApproves", isCapacityReason) === "NoHold";
}

function adapter_field_automatedReview(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: AutomatedReview, event: Event): boolean {
  if (event.type === "recordJudgment") return canRecordJudgment(current, event.revision);
  if (event.type === "holdUnjudged") return canHoldUnjudged(current, event.waitedMs, event.matchingOn);
  if (event.type === "staffDecide") return canStaffDecide(current, event.revision, event.approve);
  if (event.type === "staffReroll") return canStaffReroll(current, event.revision, event.late);
  if (event.type === "stopApproved") return canStopApproved(current, event.revealed);
  if (event.type === "expireReview") return canExpireReview(current, event.late);
  if (event.type === "closeReview") return canCloseReview(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: AutomatedReview, event: Event): AutomatedReview {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "recordJudgment") return canRecordJudgment(current, event.revision) ? recordJudgment(current, event.revision, event.verdict, event.packetCurrent, event.gatesPass, event.late) : current;
  if (event.type === "holdUnjudged") return canHoldUnjudged(current, event.waitedMs, event.matchingOn) ? holdUnjudged(current, event.waitedMs, event.matchingOn) : current;
  if (event.type === "staffDecide") return canStaffDecide(current, event.revision, event.approve) ? staffDecide(current, event.revision, event.approve, event.gatesPass, event.late) : current;
  if (event.type === "staffReroll") return canStaffReroll(current, event.revision, event.late) ? staffReroll(current, event.revision, event.late, event.replacementFound) : current;
  if (event.type === "stopApproved") return canStopApproved(current, event.revealed) ? stopApproved(current, event.revealed) : current;
  if (event.type === "expireReview") return canExpireReview(current, event.late) ? expireReview(current, event.late) : current;
  if (event.type === "closeReview") return canCloseReview(current) ? closeReview(current) : current;
  return current;
}

/**
 * Turn an untrusted value into an event, or undefined if it is not one. Use it wherever events enter the program:
 * the proofs assume whole numbers and plain data, and this is what makes that true. The result is a fresh copy
 * with exactly the fields the event has, so nothing the caller keeps can change it afterwards. @throws {never}
 */
//@ skip
export function parseEvent(x: unknown): Event | undefined {
  try {
    if (typeof x !== "object" || x === null || Array.isArray(x)) return undefined;
    const raw = x as Record<string, unknown>;
    const type = Object.hasOwn(raw, "type") ? raw.type : undefined;
    if (type === "recordJudgment") { const r0 = Object.hasOwn(raw, "revision") ? raw["revision"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "verdict") ? raw["verdict"] : undefined; const p1 = (r1 === "JudgeApproves" || r1 === "JudgeFlags" || r1 === "JudgeUndecided" || r1 === "JudgeCannotRun") ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "packetCurrent") ? raw["packetCurrent"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "gatesPass") ? raw["gatesPass"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; const r4 = Object.hasOwn(raw, "late") ? raw["late"] : undefined; const p4 = typeof r4 === "boolean" ? r4 : undefined; if (p4 === undefined) return undefined; return { type: "recordJudgment", revision: p0, verdict: p1, packetCurrent: p2, gatesPass: p3, late: p4 }; }
    if (type === "holdUnjudged") { const r0 = Object.hasOwn(raw, "waitedMs") ? raw["waitedMs"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "matchingOn") ? raw["matchingOn"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "holdUnjudged", waitedMs: p0, matchingOn: p1 }; }
    if (type === "staffDecide") { const r0 = Object.hasOwn(raw, "revision") ? raw["revision"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "approve") ? raw["approve"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "gatesPass") ? raw["gatesPass"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "late") ? raw["late"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; return { type: "staffDecide", revision: p0, approve: p1, gatesPass: p2, late: p3 }; }
    if (type === "staffReroll") { const r0 = Object.hasOwn(raw, "revision") ? raw["revision"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "late") ? raw["late"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "replacementFound") ? raw["replacementFound"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "staffReroll", revision: p0, late: p1, replacementFound: p2 }; }
    if (type === "stopApproved") { const r0 = Object.hasOwn(raw, "revealed") ? raw["revealed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "stopApproved", revealed: p0 }; }
    if (type === "expireReview") { const r0 = Object.hasOwn(raw, "late") ? raw["late"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "expireReview", late: p0 }; }
    if (type === "closeReview") return { type: "closeReview" };
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Turn an untrusted value, such as a state loaded from storage, into a state, or undefined if it is not one. It must
 * have exactly the state's shape (no other fields, whole numbers within their declared bounds, sets that hold nothing
 * twice, prototype-free maps) and satisfy every `always` rule. The result is a fresh copy, so nothing the caller
 * keeps can change it afterwards. @throws {never}
 */
//@ skip
export function parseState(x: unknown): AutomatedReview | undefined {
  try {
    const parse_AutomatedReview = (v: unknown): AutomatedReview | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 3) return undefined; const f0_r0 = adapter_field_automatedReview(o0, "phase"); const f0_v0 = (f0_r0 === "AwaitingJudge" || f0_r0 === "HeldForStaff" || f0_r0 === "ReviewApproved" || f0_r0 === "ReviewStopped" || f0_r0 === "ReviewRejected" || f0_r0 === "ReviewExpired" || f0_r0 === "ReviewInvalidated") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_automatedReview(o0, "revision"); const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_automatedReview(o0, "approver"); const f0_v2 = (f0_r2 === "NoApprover" || f0_r2 === "JudgeApprover" || f0_r2 === "StaffApprover") ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; return { phase: f0_v0, revision: f0_v1, approver: f0_v2 }; };
    const parsed: AutomatedReview | undefined = parse_AutomatedReview(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): AutomatedReview {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_automatedReview(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}

/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set). @throws {never} */
export function equal_automatedReview(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equal_automatedReview(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => Object.hasOwn(b, k) && equal_automatedReview((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** Whole-number division as Quint does it: towards zero. */
//@ pure
export function quotient_automatedReview(a: number, b: number): number {
  //@ requires b !== 0
  if (b === 0) throw new RangeError("an integer cannot be divided by zero");
  return (a < 0 === b < 0 ? 1 : -1) * Math.floor(Math.abs(a) / Math.abs(b)) + 0;
}

/** The remainder of that division; it has the sign of the dividend. */
//@ pure
export function remainder_automatedReview(a: number, b: number): number {
  //@ requires b !== 0
  return a - b * quotient_automatedReview(a, b) + 0;
}
