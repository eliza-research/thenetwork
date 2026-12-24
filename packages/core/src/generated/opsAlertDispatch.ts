// GENERATED from spec/opsAlertDispatch.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { publicEventHorizonDays as publicEventCatalog_publicEventHorizonDays, publicEventWindowUsable as publicEventCatalog_publicEventWindowUsable, publicEventAllowed as publicEventCatalog_publicEventAllowed, publicEventFreshDays as publicEventCatalog_publicEventFreshDays, publicEventScanMaxBytes as publicEventCatalog_publicEventScanMaxBytes, publicEventScanRowLimit as publicEventCatalog_publicEventScanRowLimit, publicEventScanResponseAllowed as publicEventCatalog_publicEventScanResponseAllowed, publicEventScanComplete as publicEventCatalog_publicEventScanComplete, lawPartialEventScanCannotPublish as publicEventCatalog_lawPartialEventScanCannotPublish, publicEventPublicationNewer as publicEventCatalog_publicEventPublicationNewer, publicEventCatalogFresh as publicEventCatalog_publicEventCatalogFresh, lawCatalogExpiresAtLimit as publicEventCatalog_lawCatalogExpiresAtLimit, publicEventDuplicateAllowed as publicEventCatalog_publicEventDuplicateAllowed, lawConflictingPublicEventRowsCannotPublish as publicEventCatalog_lawConflictingPublicEventRowsCannotPublish, publicEventRevisionMatches as publicEventCatalog_publicEventRevisionMatches, publicEventMemberAllowsMatch as publicEventCatalog_publicEventMemberAllowsMatch, lawEventMinimumAgeAppliesToAdults as publicEventCatalog_lawEventMinimumAgeAppliesToAdults, publicEventClaimAllowed as publicEventCatalog_publicEventClaimAllowed, lawMovedPublicEventCannotAuthorizeClaim as publicEventCatalog_lawMovedPublicEventCannotAuthorizeClaim, closedPublicEventIsUnsent as publicEventCatalog_closedPublicEventIsUnsent, publicBookedEventLinkAllowed as publicEventCatalog_publicBookedEventLinkAllowed, publicEventRefreshMs as publicEventCatalog_publicEventRefreshMs, publicEventRetryMs as publicEventCatalog_publicEventRetryMs, publicEventRefreshDue as publicEventCatalog_publicEventRefreshDue, lawRefreshDueBeforeCatalogExpires as publicEventCatalog_lawRefreshDueBeforeCatalogExpires, lawRecentAttemptWaits as publicEventCatalog_lawRecentAttemptWaits } from "./publicEventCatalog.ts";

/** Story: Receive useful operations alerts without duplicate notices / An alert sends when it starts, gets worse, or reaches its repeat time (spec/opsAlertDispatch.md) */
export type FiringPlan = "StartAlert" | "SendAgain" | "UpdateOnly";
/** Story: Receive useful operations alerts without duplicate notices / An alert sends when it starts, gets worse, or reaches its repeat time (spec/opsAlertDispatch.md) */
export interface FiringEvidence { episodeOpen: boolean; postedBefore: boolean; latestLevel: string; sentLevel: string; bumpOnCount: boolean; latestCount: number; sentCount: number; elapsedMs: number; repeatMs: number }
/** Story: Receive useful operations alerts without duplicate notices / An absent alert resolves after a successful notice (spec/opsAlertDispatch.md) */
export type MissingPlan = "KeepEpisode" | "CloseQuietly" | "SendResolution";
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) */
export type DispatchPhase = "AwaitingNotices" | "NoNotices" | "HeldByLimit" | "PostingNotices" | "NoticesAccepted" | "PostRejected";
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) */
export interface AlertDispatch { phase: DispatchPhase }
/** Story: Report the result of each operations round / A completed round reports the post separately from its heartbeat (spec/opsAlertDispatch.md) */
export interface RoundReport { logSummary: boolean; logFailure: boolean; logLimit: boolean; pingHeartbeat: boolean }
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) */
export type TurnWatchCondition = "RepliesUnconfirmed" | "TurnUnresolved" | "DeliveryUnknown";
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) */
export type TurnWatchReceipt = "NoReceipt" | "ReceiptUnknown" | "ReceiptRejected" | "ReceiptAccepted";

/** One variant per transition in the spec. */
export type Event =
  | { type: "prepareDispatch"; noticeCount: number; postsLastHour: number; hourlyLimit: number }
  | { type: "recordDelivery"; accepted: boolean };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/opsAlertDispatch.md","transitions":{"prepareDispatch":"Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour","recordDelivery":"Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour"},"guards":{"prepareDispatch":"Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour","recordDelivery":"Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour"},"schemas":{"FiringPlan":"Story: Receive useful operations alerts without duplicate notices / An alert sends when it starts, gets worse, or reaches its repeat time","FiringEvidence":"Story: Receive useful operations alerts without duplicate notices / An alert sends when it starts, gets worse, or reaches its repeat time","MissingPlan":"Story: Receive useful operations alerts without duplicate notices / An absent alert resolves after a successful notice","DispatchPhase":"Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour","AlertDispatch":"Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour","RoundReport":"Story: Report the result of each operations round / A completed round reports the post separately from its heartbeat","TurnWatchCondition":"Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold","TurnWatchReceipt":"Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold"}};

/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) */
export const alertPostWindowMs: number = 3600000;
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) */
export const initial: AlertDispatch = { phase: "AwaitingNotices" };
/** Story: Report the result of each operations round / Collect scheduled rounds and reuse fresh metrics (spec/opsAlertDispatch.md) */
export const metricsFreshMs: number = 15000;
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) */
export const turnWatchComplianceAfterMs: number = 120000;
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) */
export const turnWatchReplyAfterMs: number = 900000;
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) */
export const turnWatchWindowMs: number = 86400000;
/** Story: Hear when the public event catalog stops refreshing / The catalog alerts when its last scan is older than a day and one retry (spec/opsAlertDispatch.md) */
export const catalogStaleAfterMs: number = exact_opsAlertDispatch(publicEventCatalog_publicEventRefreshMs + publicEventCatalog_publicEventRetryMs);
/** Story: Hear when the review judge stops working or approves too much / The review judge alerts when it cannot run or approves above its qualified rate (spec/opsAlertDispatch.md) */
export const judgeCannotRunAlertAbove: number = 10;
/** Story: Hear when the review judge stops working or approves too much / The review judge alerts when it cannot run or approves above its qualified rate (spec/opsAlertDispatch.md) */
export const judgeRateMinDecisions: number = 20;
/** Story: Hear when the review judge stops working or approves too much / The review judge alerts when it cannot run or approves above its qualified rate (spec/opsAlertDispatch.md) */
export const judgeRateMarginBp: number = 1000;

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: AlertDispatch): boolean {
  return true;
}

/** Story: Receive useful operations alerts without duplicate notices / Pending delivery does not affect the failure rate (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function countSendOutcome(waiting: boolean): boolean {
  return !waiting;
}

/** Story: Receive useful operations alerts without duplicate notices / Pending delivery does not affect the failure rate (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function reportedSmsTotal(exactTotalAvailable: boolean, exactTotal: number, legacyTotal: number): number {
  return exactTotalAvailable ? exactTotal : legacyTotal;
}

/** Story: Receive useful operations alerts without duplicate notices / Pending delivery does not affect the failure rate (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawPendingDeliveryHasNoOutcome(waiting: boolean): boolean {
  //@ ensures \result === true
  return !waiting || !countSendOutcome(waiting);
}

/** Story: Receive useful operations alerts without duplicate notices / Pending delivery does not affect the failure rate (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawAnExactSmsZeroReplacesTheLegacyTotal(legacyTotal: number): boolean {
  //@ ensures \result === true
  return reportedSmsTotal(true, 0, legacyTotal) === 0;
}

/** Story: Receive useful operations alerts without duplicate notices / An alert sends when it starts, gets worse, or reaches its repeat time (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function chooseFiringPlan(e: FiringEvidence): FiringPlan {
  return !e.episodeOpen ? "StartAlert" : (!e.postedBefore || (e.latestLevel === "bad" && e.sentLevel === "warn") || (e.bumpOnCount && e.latestCount > e.sentCount) || e.elapsedMs >= e.repeatMs ? "SendAgain" : "UpdateOnly");
}

/** Story: Receive useful operations alerts without duplicate notices / An absent alert resolves after a successful notice (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function chooseMissingPlan(episodeOpen: boolean, seenThisRound: boolean, postedBefore: boolean, sourceReadable: boolean): MissingPlan {
  return !episodeOpen || seenThisRound || !sourceReadable ? "KeepEpisode" : (postedBefore ? "SendResolution" : "CloseQuietly");
}

/** Story: Receive useful operations alerts without duplicate notices / An absent alert resolves after a successful notice (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawUnreadSourceKeepsEpisode(episodeOpen: boolean, seenThisRound: boolean, postedBefore: boolean): boolean {
  //@ ensures \result === true
  return chooseMissingPlan(episodeOpen, seenThisRound, postedBefore, false) === "KeepEpisode";
}

/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function canPrepareDispatch(s: AlertDispatch): boolean {
  return s.phase === "AwaitingNotices";
}

/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function prepareDispatch(s: AlertDispatch, noticeCount: number, postsLastHour: number, hourlyLimit: number): AlertDispatch {
  //@ ensures (inv(s) && canPrepareDispatch(s)) ==> stepResultFollowsAttempt(s, \result)
  return { phase: noticeCount === 0 ? "NoNotices" : (postsLastHour >= hourlyLimit ? "HeldByLimit" : "PostingNotices") };
}

/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function canRecordDelivery(s: AlertDispatch): boolean {
  return s.phase === "PostingNotices";
}

/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function recordDelivery(s: AlertDispatch, accepted: boolean): AlertDispatch {
  //@ ensures (inv(s) && canRecordDelivery(s)) ==> stepResultFollowsAttempt(s, \result)
  return { phase: accepted ? "NoticesAccepted" : "PostRejected" };
}

/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function batchWasAttempted(s: AlertDispatch): boolean {
  return s.phase === "NoticesAccepted" || s.phase === "PostRejected";
}

/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function batchWasAccepted(s: AlertDispatch): boolean {
  return s.phase === "NoticesAccepted";
}

/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function batchWasHeld(s: AlertDispatch): boolean {
  return s.phase === "HeldByLimit";
}

/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function stepResultFollowsAttempt(before: AlertDispatch, after: AlertDispatch): boolean {
  return !(batchWasAttempted(after) && !batchWasAttempted(before)) || before.phase === "PostingNotices";
}

/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function sometimesHeld(s: AlertDispatch): boolean {
  return batchWasHeld(s);
}

/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function sometimesAccepted(s: AlertDispatch): boolean {
  return batchWasAccepted(s);
}

/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function sometimesRejected(s: AlertDispatch): boolean {
  return s.phase === "PostRejected";
}

/** Story: Report the result of each operations round / Collect scheduled rounds and reuse fresh metrics (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function opsRoundDue(elapsedMs: number, intervalMs: number): boolean {
  return !(elapsedMs < intervalMs);
}

/** Story: Report the result of each operations round / Collect scheduled rounds and reuse fresh metrics (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function cachedOpsMetricsFresh(elapsedMs: number): boolean {
  return elapsedMs < metricsFreshMs;
}

/** Story: Report the result of each operations round / A completed round reports the post separately from its heartbeat (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function roundReport(hasNotices: boolean, postAttempted: boolean, delivered: boolean, heldNotices: boolean, heartbeatConfigured: boolean): RoundReport {
  return { logSummary: hasNotices, logFailure: postAttempted && !delivered, logLimit: heldNotices, pingHeartbeat: heartbeatConfigured };
}

/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function turnWatchUnconfirmed(receipt: TurnWatchReceipt, complianceReply: boolean): boolean {
  return receipt === "NoReceipt" || receipt === "ReceiptUnknown" || (receipt === "ReceiptRejected" && complianceReply);
}

/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawAcceptedReceiptConfirms(complianceReply: boolean): boolean {
  //@ ensures \result === true
  return !turnWatchUnconfirmed("ReceiptAccepted", complianceReply);
}

/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawRejectedComplianceIsWatched(receipt: TurnWatchReceipt): boolean {
  //@ ensures \result === true
  return !turnWatchUnconfirmed(receipt, false) || turnWatchUnconfirmed(receipt, true);
}

/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function turnWatchPossibleCompliance(condition: TurnWatchCondition, complianceReply: boolean): boolean {
  return condition === "TurnUnresolved" || complianceReply;
}

/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function turnWatchAfterMs(possibleCompliance: boolean): number {
  return possibleCompliance ? turnWatchComplianceAfterMs : turnWatchReplyAfterMs;
}

/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function turnWatchOverdue(condition: TurnWatchCondition, complianceReply: boolean, ageMs: number): boolean {
  return ageMs >= turnWatchAfterMs(turnWatchPossibleCompliance(condition, complianceReply)) && (condition === "TurnUnresolved" || ageMs < turnWatchWindowMs);
}

/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawComplianceIsWatchedSooner(condition: TurnWatchCondition, ageMs: number): boolean {
  //@ ensures \result === true
  return !turnWatchOverdue(condition, false, ageMs) || turnWatchOverdue(condition, true, ageMs);
}

/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawFreshTurnIsNotOverdue(condition: TurnWatchCondition, complianceReply: boolean, ageMs: number): boolean {
  //@ ensures \result === true
  return !(ageMs < turnWatchComplianceAfterMs) || !turnWatchOverdue(condition, complianceReply, ageMs);
}

/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawUnresolvedTurnStaysWatched(complianceReply: boolean, ageMs: number): boolean {
  //@ ensures \result === true
  return !(ageMs >= turnWatchComplianceAfterMs) || turnWatchOverdue("TurnUnresolved", complianceReply, ageMs);
}

/** Story: Hear when a shared-line turn may have reached nobody / Each condition is one alert, and a possible STOP makes it bad and first (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function turnWatchAlertKey(condition: TurnWatchCondition): string {
  return condition === "RepliesUnconfirmed" ? "turn_unconfirmed" : (condition === "TurnUnresolved" ? "turn_unresolved" : "deliver_unknown");
}

/** Story: Hear when a shared-line turn may have reached nobody / Each condition is one alert, and a possible STOP makes it bad and first (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function turnWatchRaises(overdueCount: number): boolean {
  return overdueCount > 0;
}

/** Story: Hear when a shared-line turn may have reached nobody / Each condition is one alert, and a possible STOP makes it bad and first (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function turnWatchLevel(complianceCount: number): string {
  return complianceCount > 0 ? "bad" : "warn";
}

/** Story: Hear when a shared-line turn may have reached nobody / Each condition is one alert, and a possible STOP makes it bad and first (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function turnWatchLeads(complianceCount: number): boolean {
  return complianceCount > 0;
}

/** Story: Hear when a shared-line turn may have reached nobody / Each condition is one alert, and a possible STOP makes it bad and first (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawPossibleStopIsBad(complianceCount: number): boolean {
  //@ ensures \result === true
  return !(complianceCount > 0) || (turnWatchLevel(complianceCount) === "bad" && turnWatchLeads(complianceCount));
}

/** Story: Hear when a shared-line turn may have reached nobody / Each condition is one alert, and a possible STOP makes it bad and first (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawTurnWatchKeysDiffer(first: TurnWatchCondition, second: TurnWatchCondition): boolean {
  //@ ensures \result === true
  return !(first !== second) || turnWatchAlertKey(first) !== turnWatchAlertKey(second);
}

/** Story: Hear when the public event catalog stops refreshing / The catalog alerts when its last scan is older than a day and one retry (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function catalogScanOverdue(scanned: boolean, scanAgeMs: number, uptimeMs: number): boolean {
  return scanned ? scanAgeMs > catalogStaleAfterMs : uptimeMs > catalogStaleAfterMs;
}

/** Story: Hear when the public event catalog stops refreshing / The catalog alerts when its last scan is older than a day and one retry (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawRecentScanIsQuiet(scanAgeMs: number, uptimeMs: number): boolean {
  //@ ensures \result === true
  return !(scanAgeMs <= catalogStaleAfterMs) || !catalogScanOverdue(true, scanAgeMs, uptimeMs);
}

/** Story: Hear when the public event catalog stops refreshing / The catalog alerts when its last scan is older than a day and one retry (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawMissedDayAndRetryAlerts(uptimeMs: number): boolean {
  //@ ensures \result === true
  return catalogScanOverdue(true, exact_opsAlertDispatch(catalogStaleAfterMs + 1), uptimeMs);
}

/** Story: Hear when the public event catalog stops refreshing / The catalog alerts when its last scan is older than a day and one retry (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawNewProcessWaitsForFirstScan(scanAgeMs: number): boolean {
  //@ ensures \result === true
  return !catalogScanOverdue(false, scanAgeMs, catalogStaleAfterMs);
}

/** Story: Hear when the review judge stops working or approves too much / The review judge alerts when it cannot run or approves above its qualified rate (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function judgeDownRaises(cannotRun: number): boolean {
  return cannotRun > judgeCannotRunAlertAbove;
}

/** Story: Hear when the review judge stops working or approves too much / The review judge alerts when it cannot run or approves above its qualified rate (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function judgeRateRaises(approved: number, held: number, qualified: boolean, qualifiedRateBp: number): boolean {
  return qualified && exact_opsAlertDispatch(approved + held) >= judgeRateMinDecisions && exact_opsAlertDispatch(approved * 10000) > exact_opsAlertDispatch(exact_opsAlertDispatch(qualifiedRateBp + judgeRateMarginBp) * exact_opsAlertDispatch(approved + held));
}

/** Story: Hear when the review judge stops working or approves too much / The review judge alerts when it cannot run or approves above its qualified rate (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawFewDecisionsAreQuiet(approved: number, held: number, qualifiedRateBp: number): boolean {
  //@ ensures \result === true
  return !(exact_opsAlertDispatch(approved + held) < judgeRateMinDecisions) || !judgeRateRaises(approved, held, true, qualifiedRateBp);
}

/** Story: Hear when the review judge stops working or approves too much / The review judge alerts when it cannot run or approves above its qualified rate (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawNoRecordIsQuiet(approved: number, held: number, qualifiedRateBp: number): boolean {
  //@ ensures \result === true
  return !judgeRateRaises(approved, held, false, qualifiedRateBp);
}

/** Story: Hear when the review judge stops working or approves too much / The review judge alerts when it cannot run or approves above its qualified rate (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawTenCannotRunIsQuiet(cannotRun: number): boolean {
  //@ ensures \result === true
  return !(cannotRun <= judgeCannotRunAlertAbove) || !judgeDownRaises(cannotRun);
}

function adapter_field_opsAlertDispatch(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: AlertDispatch, event: Event): boolean {
  if (event.type === "prepareDispatch") return canPrepareDispatch(current);
  if (event.type === "recordDelivery") return canRecordDelivery(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: AlertDispatch, event: Event): AlertDispatch {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "prepareDispatch") return canPrepareDispatch(current) ? prepareDispatch(current, event.noticeCount, event.postsLastHour, event.hourlyLimit) : current;
  if (event.type === "recordDelivery") return canRecordDelivery(current) ? recordDelivery(current, event.accepted) : current;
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
    if (type === "prepareDispatch") { const r0 = Object.hasOwn(raw, "noticeCount") ? raw["noticeCount"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "postsLastHour") ? raw["postsLastHour"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "hourlyLimit") ? raw["hourlyLimit"] : undefined; const p2 = typeof r2 === "number" && Number.isSafeInteger(r2) ? r2 + 0 : undefined; if (p2 === undefined) return undefined; return { type: "prepareDispatch", noticeCount: p0, postsLastHour: p1, hourlyLimit: p2 }; }
    if (type === "recordDelivery") { const r0 = Object.hasOwn(raw, "accepted") ? raw["accepted"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "recordDelivery", accepted: p0 }; }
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
export function parseState(x: unknown): AlertDispatch | undefined {
  try {
    const parse_AlertDispatch = (v: unknown): AlertDispatch | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 1) return undefined; const f0_r0 = adapter_field_opsAlertDispatch(o0, "phase"); const f0_v0 = (f0_r0 === "AwaitingNotices" || f0_r0 === "NoNotices" || f0_r0 === "HeldByLimit" || f0_r0 === "PostingNotices" || f0_r0 === "NoticesAccepted" || f0_r0 === "PostRejected") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; return { phase: f0_v0 }; };
    const parsed: AlertDispatch | undefined = parse_AlertDispatch(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): AlertDispatch {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_opsAlertDispatch(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}
