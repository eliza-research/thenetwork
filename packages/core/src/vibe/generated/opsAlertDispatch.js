// Generated from spec/opsAlertDispatch.md via Vibestack and VibeLang. Run pnpm run spec:sync.
// GENERATED from spec/opsAlertDispatch.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { publicEventRefreshMs as publicEventCatalog_publicEventRefreshMs, publicEventRetryMs as publicEventCatalog_publicEventRetryMs } from "./publicEventCatalog.js";
export const adapter_rules = { "source": "spec/opsAlertDispatch.md", "transitions": { "prepareDispatch": "Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour", "recordDelivery": "Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour" }, "guards": { "prepareDispatch": "Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour", "recordDelivery": "Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour" }, "schemas": { "FiringPlan": "Story: Receive useful operations alerts without duplicate notices / An alert sends when it starts, gets worse, or reaches its repeat time", "FiringEvidence": "Story: Receive useful operations alerts without duplicate notices / An alert sends when it starts, gets worse, or reaches its repeat time", "MissingPlan": "Story: Receive useful operations alerts without duplicate notices / An absent alert resolves after a successful notice", "DispatchPhase": "Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour", "AlertDispatch": "Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour", "RoundReport": "Story: Report the result of each operations round / A completed round reports the post separately from its heartbeat", "TurnWatchCondition": "Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold", "TurnWatchReceipt": "Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold" } };
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) */
export const alertPostWindowMs = 3600000;
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) */
export const initial = { phase: "AwaitingNotices" };
/** Story: Report the result of each operations round / Collect scheduled rounds and reuse fresh metrics (spec/opsAlertDispatch.md) */
export const metricsFreshMs = 15000;
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) */
export const turnWatchComplianceAfterMs = 120000;
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) */
export const turnWatchReplyAfterMs = 900000;
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) */
export const turnWatchWindowMs = 86400000;
/** Story: Hear when the public event catalog stops refreshing / The catalog alerts when its last scan is older than a day and one retry (spec/opsAlertDispatch.md) */
export const catalogStaleAfterMs = exact_opsAlertDispatch(publicEventCatalog_publicEventRefreshMs + publicEventCatalog_publicEventRetryMs);
/** Story: Hear when the review judge stops working or approves too much / The review judge alerts when it cannot run or approves above its qualified rate (spec/opsAlertDispatch.md) */
export const judgeCannotRunAlertAbove = 10;
/** Story: Hear when the review judge stops working or approves too much / The review judge alerts when it cannot run or approves above its qualified rate (spec/opsAlertDispatch.md) */
export const judgeRateMinDecisions = 20;
/** Story: Hear when the review judge stops working or approves too much / The review judge alerts when it cannot run or approves above its qualified rate (spec/opsAlertDispatch.md) */
export const judgeRateMarginBp = 1000;
/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current) {
    return true;
}
/** Story: Receive useful operations alerts without duplicate notices / Pending delivery does not affect the failure rate (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function countSendOutcome(waiting) {
    return !waiting;
}
/** Story: Receive useful operations alerts without duplicate notices / Pending delivery does not affect the failure rate (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function reportedSmsTotal(exactTotalAvailable, exactTotal, legacyTotal) {
    return exactTotalAvailable ? exactTotal : legacyTotal;
}
/** Story: Receive useful operations alerts without duplicate notices / Pending delivery does not affect the failure rate (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawPendingDeliveryHasNoOutcome(waiting) {
    //@ ensures \result === true
    return !waiting || !countSendOutcome(waiting);
}
/** Story: Receive useful operations alerts without duplicate notices / Pending delivery does not affect the failure rate (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawAnExactSmsZeroReplacesTheLegacyTotal(legacyTotal) {
    //@ ensures \result === true
    return reportedSmsTotal(true, 0, legacyTotal) === 0;
}
/** Story: Receive useful operations alerts without duplicate notices / An alert sends when it starts, gets worse, or reaches its repeat time (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function chooseFiringPlan(e) {
    return !e.episodeOpen ? "StartAlert" : (!e.postedBefore || (e.latestLevel === "bad" && e.sentLevel === "warn") || (e.bumpOnCount && e.latestCount > e.sentCount) || e.elapsedMs >= e.repeatMs ? "SendAgain" : "UpdateOnly");
}
/** Story: Receive useful operations alerts without duplicate notices / An absent alert resolves after a successful notice (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function chooseMissingPlan(episodeOpen, seenThisRound, postedBefore, sourceReadable) {
    return !episodeOpen || seenThisRound || !sourceReadable ? "KeepEpisode" : (postedBefore ? "SendResolution" : "CloseQuietly");
}
/** Story: Receive useful operations alerts without duplicate notices / An absent alert resolves after a successful notice (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawUnreadSourceKeepsEpisode(episodeOpen, seenThisRound, postedBefore) {
    //@ ensures \result === true
    return chooseMissingPlan(episodeOpen, seenThisRound, postedBefore, false) === "KeepEpisode";
}
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function canPrepareDispatch(s) {
    return s.phase === "AwaitingNotices";
}
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function prepareDispatch(s, noticeCount, postsLastHour, hourlyLimit) {
    //@ ensures (inv(s) && canPrepareDispatch(s)) ==> stepResultFollowsAttempt(s, \result)
    return { phase: noticeCount === 0 ? "NoNotices" : (postsLastHour >= hourlyLimit ? "HeldByLimit" : "PostingNotices") };
}
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function canRecordDelivery(s) {
    return s.phase === "PostingNotices";
}
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function recordDelivery(s, accepted) {
    //@ ensures (inv(s) && canRecordDelivery(s)) ==> stepResultFollowsAttempt(s, \result)
    return { phase: accepted ? "NoticesAccepted" : "PostRejected" };
}
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function batchWasAttempted(s) {
    return s.phase === "NoticesAccepted" || s.phase === "PostRejected";
}
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function batchWasAccepted(s) {
    return s.phase === "NoticesAccepted";
}
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function batchWasHeld(s) {
    return s.phase === "HeldByLimit";
}
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function stepResultFollowsAttempt(before, after) {
    return !(batchWasAttempted(after) && !batchWasAttempted(before)) || before.phase === "PostingNotices";
}
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function sometimesHeld(s) {
    return batchWasHeld(s);
}
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function sometimesAccepted(s) {
    return batchWasAccepted(s);
}
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function sometimesRejected(s) {
    return s.phase === "PostRejected";
}
/** Story: Report the result of each operations round / Collect scheduled rounds and reuse fresh metrics (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function opsRoundDue(elapsedMs, intervalMs) {
    return !(elapsedMs < intervalMs);
}
/** Story: Report the result of each operations round / Collect scheduled rounds and reuse fresh metrics (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function cachedOpsMetricsFresh(elapsedMs) {
    return elapsedMs < metricsFreshMs;
}
/** Story: Report the result of each operations round / A completed round reports the post separately from its heartbeat (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function roundReport(hasNotices, postAttempted, delivered, heldNotices, heartbeatConfigured) {
    return { logSummary: hasNotices, logFailure: postAttempted && !delivered, logLimit: heldNotices, pingHeartbeat: heartbeatConfigured };
}
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function turnWatchUnconfirmed(receipt, complianceReply) {
    return receipt === "NoReceipt" || receipt === "ReceiptUnknown" || (receipt === "ReceiptRejected" && complianceReply);
}
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawAcceptedReceiptConfirms(complianceReply) {
    //@ ensures \result === true
    return !turnWatchUnconfirmed("ReceiptAccepted", complianceReply);
}
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawRejectedComplianceIsWatched(receipt) {
    //@ ensures \result === true
    return !turnWatchUnconfirmed(receipt, false) || turnWatchUnconfirmed(receipt, true);
}
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function turnWatchPossibleCompliance(condition, complianceReply) {
    return condition === "TurnUnresolved" || complianceReply;
}
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function turnWatchAfterMs(possibleCompliance) {
    return possibleCompliance ? turnWatchComplianceAfterMs : turnWatchReplyAfterMs;
}
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function turnWatchOverdue(condition, complianceReply, ageMs) {
    return ageMs >= turnWatchAfterMs(turnWatchPossibleCompliance(condition, complianceReply)) && (condition === "TurnUnresolved" || ageMs < turnWatchWindowMs);
}
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawComplianceIsWatchedSooner(condition, ageMs) {
    //@ ensures \result === true
    return !turnWatchOverdue(condition, false, ageMs) || turnWatchOverdue(condition, true, ageMs);
}
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawFreshTurnIsNotOverdue(condition, complianceReply, ageMs) {
    //@ ensures \result === true
    return !(ageMs < turnWatchComplianceAfterMs) || !turnWatchOverdue(condition, complianceReply, ageMs);
}
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawUnresolvedTurnStaysWatched(complianceReply, ageMs) {
    //@ ensures \result === true
    return !(ageMs >= turnWatchComplianceAfterMs) || turnWatchOverdue("TurnUnresolved", complianceReply, ageMs);
}
/** Story: Hear when a shared-line turn may have reached nobody / Each condition is one alert, and a possible STOP makes it bad and first (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function turnWatchAlertKey(condition) {
    return condition === "RepliesUnconfirmed" ? "turn_unconfirmed" : (condition === "TurnUnresolved" ? "turn_unresolved" : "deliver_unknown");
}
/** Story: Hear when a shared-line turn may have reached nobody / Each condition is one alert, and a possible STOP makes it bad and first (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function turnWatchRaises(overdueCount) {
    return overdueCount > 0;
}
/** Story: Hear when a shared-line turn may have reached nobody / Each condition is one alert, and a possible STOP makes it bad and first (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function turnWatchLevel(complianceCount) {
    return complianceCount > 0 ? "bad" : "warn";
}
/** Story: Hear when a shared-line turn may have reached nobody / Each condition is one alert, and a possible STOP makes it bad and first (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function turnWatchLeads(complianceCount) {
    return complianceCount > 0;
}
/** Story: Hear when a shared-line turn may have reached nobody / Each condition is one alert, and a possible STOP makes it bad and first (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawPossibleStopIsBad(complianceCount) {
    //@ ensures \result === true
    return !(complianceCount > 0) || (turnWatchLevel(complianceCount) === "bad" && turnWatchLeads(complianceCount));
}
/** Story: Hear when a shared-line turn may have reached nobody / Each condition is one alert, and a possible STOP makes it bad and first (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawTurnWatchKeysDiffer(first, second) {
    //@ ensures \result === true
    return !(first !== second) || turnWatchAlertKey(first) !== turnWatchAlertKey(second);
}
/** Story: Hear when the public event catalog stops refreshing / The catalog alerts when its last scan is older than a day and one retry (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function catalogScanOverdue(scanned, scanAgeMs, uptimeMs) {
    return scanned ? scanAgeMs > catalogStaleAfterMs : uptimeMs > catalogStaleAfterMs;
}
/** Story: Hear when the public event catalog stops refreshing / The catalog alerts when its last scan is older than a day and one retry (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawRecentScanIsQuiet(scanAgeMs, uptimeMs) {
    //@ ensures \result === true
    return !(scanAgeMs <= catalogStaleAfterMs) || !catalogScanOverdue(true, scanAgeMs, uptimeMs);
}
/** Story: Hear when the public event catalog stops refreshing / The catalog alerts when its last scan is older than a day and one retry (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawMissedDayAndRetryAlerts(uptimeMs) {
    //@ ensures \result === true
    return catalogScanOverdue(true, exact_opsAlertDispatch(catalogStaleAfterMs + 1), uptimeMs);
}
/** Story: Hear when the public event catalog stops refreshing / The catalog alerts when its last scan is older than a day and one retry (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawNewProcessWaitsForFirstScan(scanAgeMs) {
    //@ ensures \result === true
    return !catalogScanOverdue(false, scanAgeMs, catalogStaleAfterMs);
}
/** Story: Hear when the review judge stops working or approves too much / The review judge alerts when it cannot run or approves above its qualified rate (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function judgeDownRaises(cannotRun) {
    return cannotRun > judgeCannotRunAlertAbove;
}
/** Story: Hear when the review judge stops working or approves too much / The review judge alerts when it cannot run or approves above its qualified rate (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function judgeRateRaises(approved, held, qualified, qualifiedRateBp) {
    return qualified && exact_opsAlertDispatch(approved + held) >= judgeRateMinDecisions && exact_opsAlertDispatch(approved * 10000) > exact_opsAlertDispatch(exact_opsAlertDispatch(qualifiedRateBp + judgeRateMarginBp) * exact_opsAlertDispatch(approved + held));
}
/** Story: Hear when the review judge stops working or approves too much / The review judge alerts when it cannot run or approves above its qualified rate (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawFewDecisionsAreQuiet(approved, held, qualifiedRateBp) {
    //@ ensures \result === true
    return !(exact_opsAlertDispatch(approved + held) < judgeRateMinDecisions) || !judgeRateRaises(approved, held, true, qualifiedRateBp);
}
/** Story: Hear when the review judge stops working or approves too much / The review judge alerts when it cannot run or approves above its qualified rate (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawNoRecordIsQuiet(approved, held, qualifiedRateBp) {
    //@ ensures \result === true
    return !judgeRateRaises(approved, held, false, qualifiedRateBp);
}
/** Story: Hear when the review judge stops working or approves too much / The review judge alerts when it cannot run or approves above its qualified rate (spec/opsAlertDispatch.md) @throws {never} */
//@ pure
export function lawTenCannotRunIsQuiet(cannotRun) {
    //@ ensures \result === true
    return !(cannotRun <= judgeCannotRunAlertAbove) || !judgeDownRaises(cannotRun);
}
function adapter_field_opsAlertDispatch(record, key) {
    const property = Object.getOwnPropertyDescriptor(record, key);
    return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}
/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current, event) {
    if (event.type === "prepareDispatch")
        return canPrepareDispatch(current);
    if (event.type === "recordDelivery")
        return canRecordDelivery(current);
    return false;
}
/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current, event) {
    //@ requires inv(current)
    //@ ensures inv(\result)
    if (event.type === "prepareDispatch")
        return canPrepareDispatch(current) ? prepareDispatch(current, event.noticeCount, event.postsLastHour, event.hourlyLimit) : current;
    if (event.type === "recordDelivery")
        return canRecordDelivery(current) ? recordDelivery(current, event.accepted) : current;
    return current;
}
/**
 * Turn an untrusted value into an event, or undefined if it is not one. Use it wherever events enter the program:
 * the proofs assume whole numbers and plain data, and this is what makes that true. The result is a fresh copy
 * with exactly the fields the event has, so nothing the caller keeps can change it afterwards. @throws {never}
 */
//@ skip
export function parseEvent(x) {
    try {
        if (typeof x !== "object" || x === null || Array.isArray(x))
            return undefined;
        const raw = x;
        const type = Object.hasOwn(raw, "type") ? raw.type : undefined;
        if (type === "prepareDispatch") {
            const r0 = Object.hasOwn(raw, "noticeCount") ? raw["noticeCount"] : undefined;
            const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined;
            if (p0 === undefined)
                return undefined;
            const r1 = Object.hasOwn(raw, "postsLastHour") ? raw["postsLastHour"] : undefined;
            const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined;
            if (p1 === undefined)
                return undefined;
            const r2 = Object.hasOwn(raw, "hourlyLimit") ? raw["hourlyLimit"] : undefined;
            const p2 = typeof r2 === "number" && Number.isSafeInteger(r2) ? r2 + 0 : undefined;
            if (p2 === undefined)
                return undefined;
            return { type: "prepareDispatch", noticeCount: p0, postsLastHour: p1, hourlyLimit: p2 };
        }
        if (type === "recordDelivery") {
            const r0 = Object.hasOwn(raw, "accepted") ? raw["accepted"] : undefined;
            const p0 = typeof r0 === "boolean" ? r0 : undefined;
            if (p0 === undefined)
                return undefined;
            return { type: "recordDelivery", accepted: p0 };
        }
        return undefined;
    }
    catch {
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
export function parseState(x) {
    try {
        const parse_AlertDispatch = (v) => { if (typeof v !== "object" || v === null || Array.isArray(v))
            return undefined; const o0 = v; if (Reflect.ownKeys(o0).length !== 1)
            return undefined; const f0_r0 = adapter_field_opsAlertDispatch(o0, "phase"); const f0_v0 = (f0_r0 === "AwaitingNotices" || f0_r0 === "NoNotices" || f0_r0 === "HeldByLimit" || f0_r0 === "PostingNotices" || f0_r0 === "NoticesAccepted" || f0_r0 === "PostRejected") ? f0_r0 : undefined; if (f0_v0 === undefined)
            return undefined; return { phase: f0_v0 }; };
        const parsed = parse_AlertDispatch(x);
        return parsed !== undefined && inv(parsed) ? parsed : undefined;
    }
    catch {
        return undefined;
    }
}
/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds() {
    //@ ensures inv(\result)
    return initial;
}
/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_opsAlertDispatch(n) {
    if (!Number.isSafeInteger(n))
        throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
    return n === 0 ? 0 : n;
}
