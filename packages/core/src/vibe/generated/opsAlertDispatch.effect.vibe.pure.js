// Generated from spec/opsAlertDispatch.md via Vibestack and VibeLang. Run pnpm run spec:sync.
import * as M from "./opsAlertDispatch.js";
import * as adapter_runtime from "./_machine.js";
/** @throws {never} */
export const adapter_rules = M.adapter_rules;
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} */
export const alertPostWindowMs = M.alertPostWindowMs;
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} */
export const initial = M.initial;
/** Story: Report the result of each operations round / Collect scheduled rounds and reuse fresh metrics (spec/opsAlertDispatch.md) @throws {never} */
export const metricsFreshMs = M.metricsFreshMs;
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} */
export const turnWatchComplianceAfterMs = M.turnWatchComplianceAfterMs;
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} */
export const turnWatchReplyAfterMs = M.turnWatchReplyAfterMs;
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} */
export const turnWatchWindowMs = M.turnWatchWindowMs;
/** Story: Hear when the public event catalog stops refreshing / The catalog alerts when its last scan is older than a day and one retry (spec/opsAlertDispatch.md) @throws {never} */
export const catalogStaleAfterMs = M.catalogStaleAfterMs;
/** Story: Hear when the review judge stops working or approves too much / The review judge alerts when it cannot run or approves above its qualified rate (spec/opsAlertDispatch.md) @throws {never} */
export const judgeCannotRunAlertAbove = M.judgeCannotRunAlertAbove;
/** Story: Hear when the review judge stops working or approves too much / The review judge alerts when it cannot run or approves above its qualified rate (spec/opsAlertDispatch.md) @throws {never} */
export const judgeRateMinDecisions = M.judgeRateMinDecisions;
/** Story: Hear when the review judge stops working or approves too much / The review judge alerts when it cannot run or approves above its qualified rate (spec/opsAlertDispatch.md) @throws {never} */
export const judgeRateMarginBp = M.judgeRateMarginBp;
/** Every `always` rule at once. Holds initially and after every transition. @throws {never} @throws {never} */
export function inv(current) { return M.inv(current); }
/** Story: Receive useful operations alerts without duplicate notices / Pending delivery does not affect the failure rate (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function countSendOutcome(waiting) { return M.countSendOutcome(waiting); }
/** Story: Receive useful operations alerts without duplicate notices / Pending delivery does not affect the failure rate (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function reportedSmsTotal(exactTotalAvailable, exactTotal, legacyTotal) { return M.reportedSmsTotal(exactTotalAvailable, exactTotal, legacyTotal); }
/** Story: Receive useful operations alerts without duplicate notices / Pending delivery does not affect the failure rate (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function lawPendingDeliveryHasNoOutcome(waiting) { return M.lawPendingDeliveryHasNoOutcome(waiting); }
/** Story: Receive useful operations alerts without duplicate notices / Pending delivery does not affect the failure rate (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function lawAnExactSmsZeroReplacesTheLegacyTotal(legacyTotal) { return M.lawAnExactSmsZeroReplacesTheLegacyTotal(legacyTotal); }
/** Story: Receive useful operations alerts without duplicate notices / An alert sends when it starts, gets worse, or reaches its repeat time (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function chooseFiringPlan(e) { return M.chooseFiringPlan(e); }
/** Story: Receive useful operations alerts without duplicate notices / An absent alert resolves after a successful notice (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function chooseMissingPlan(episodeOpen, seenThisRound, postedBefore, sourceReadable) { return M.chooseMissingPlan(episodeOpen, seenThisRound, postedBefore, sourceReadable); }
/** Story: Receive useful operations alerts without duplicate notices / An absent alert resolves after a successful notice (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function lawUnreadSourceKeepsEpisode(episodeOpen, seenThisRound, postedBefore) { return M.lawUnreadSourceKeepsEpisode(episodeOpen, seenThisRound, postedBefore); }
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function canPrepareDispatch(s) { return M.canPrepareDispatch(s); }
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function prepareDispatch(s, noticeCount, postsLastHour, hourlyLimit) { return M.prepareDispatch(s, noticeCount, postsLastHour, hourlyLimit); }
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function canRecordDelivery(s) { return M.canRecordDelivery(s); }
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function recordDelivery(s, accepted) { return M.recordDelivery(s, accepted); }
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function batchWasAttempted(s) { return M.batchWasAttempted(s); }
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function batchWasAccepted(s) { return M.batchWasAccepted(s); }
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function batchWasHeld(s) { return M.batchWasHeld(s); }
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function stepResultFollowsAttempt(before, after) { return M.stepResultFollowsAttempt(before, after); }
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function sometimesHeld(s) { return M.sometimesHeld(s); }
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function sometimesAccepted(s) { return M.sometimesAccepted(s); }
/** Story: Receive useful operations alerts without duplicate notices / One batch consumes one attempt in the rolling hour (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function sometimesRejected(s) { return M.sometimesRejected(s); }
/** Story: Report the result of each operations round / Collect scheduled rounds and reuse fresh metrics (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function opsRoundDue(elapsedMs, intervalMs) { return M.opsRoundDue(elapsedMs, intervalMs); }
/** Story: Report the result of each operations round / Collect scheduled rounds and reuse fresh metrics (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function cachedOpsMetricsFresh(elapsedMs) { return M.cachedOpsMetricsFresh(elapsedMs); }
/** Story: Report the result of each operations round / A completed round reports the post separately from its heartbeat (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function roundReport(hasNotices, postAttempted, delivered, heldNotices, heartbeatConfigured) { return M.roundReport(hasNotices, postAttempted, delivered, heldNotices, heartbeatConfigured); }
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function turnWatchUnconfirmed(receipt, complianceReply) { return M.turnWatchUnconfirmed(receipt, complianceReply); }
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function lawAcceptedReceiptConfirms(complianceReply) { return M.lawAcceptedReceiptConfirms(complianceReply); }
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function lawRejectedComplianceIsWatched(receipt) { return M.lawRejectedComplianceIsWatched(receipt); }
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function turnWatchPossibleCompliance(condition, complianceReply) { return M.turnWatchPossibleCompliance(condition, complianceReply); }
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function turnWatchAfterMs(possibleCompliance) { return M.turnWatchAfterMs(possibleCompliance); }
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function turnWatchOverdue(condition, complianceReply, ageMs) { return M.turnWatchOverdue(condition, complianceReply, ageMs); }
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function lawComplianceIsWatchedSooner(condition, ageMs) { return M.lawComplianceIsWatchedSooner(condition, ageMs); }
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function lawFreshTurnIsNotOverdue(condition, complianceReply, ageMs) { return M.lawFreshTurnIsNotOverdue(condition, complianceReply, ageMs); }
/** Story: Hear when a shared-line turn may have reached nobody / Each unconfirmed turn condition becomes overdue after its threshold (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function lawUnresolvedTurnStaysWatched(complianceReply, ageMs) { return M.lawUnresolvedTurnStaysWatched(complianceReply, ageMs); }
/** Story: Hear when a shared-line turn may have reached nobody / Each condition is one alert, and a possible STOP makes it bad and first (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function turnWatchAlertKey(condition) { return M.turnWatchAlertKey(condition); }
/** Story: Hear when a shared-line turn may have reached nobody / Each condition is one alert, and a possible STOP makes it bad and first (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function turnWatchRaises(overdueCount) { return M.turnWatchRaises(overdueCount); }
/** Story: Hear when a shared-line turn may have reached nobody / Each condition is one alert, and a possible STOP makes it bad and first (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function turnWatchLevel(complianceCount) { return M.turnWatchLevel(complianceCount); }
/** Story: Hear when a shared-line turn may have reached nobody / Each condition is one alert, and a possible STOP makes it bad and first (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function turnWatchLeads(complianceCount) { return M.turnWatchLeads(complianceCount); }
/** Story: Hear when a shared-line turn may have reached nobody / Each condition is one alert, and a possible STOP makes it bad and first (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function lawPossibleStopIsBad(complianceCount) { return M.lawPossibleStopIsBad(complianceCount); }
/** Story: Hear when a shared-line turn may have reached nobody / Each condition is one alert, and a possible STOP makes it bad and first (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function lawTurnWatchKeysDiffer(first, second) { return M.lawTurnWatchKeysDiffer(first, second); }
/** Story: Hear when the public event catalog stops refreshing / The catalog alerts when its last scan is older than a day and one retry (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function catalogScanOverdue(scanned, scanAgeMs, uptimeMs) { return M.catalogScanOverdue(scanned, scanAgeMs, uptimeMs); }
/** Story: Hear when the public event catalog stops refreshing / The catalog alerts when its last scan is older than a day and one retry (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function lawRecentScanIsQuiet(scanAgeMs, uptimeMs) { return M.lawRecentScanIsQuiet(scanAgeMs, uptimeMs); }
/** Story: Hear when the public event catalog stops refreshing / The catalog alerts when its last scan is older than a day and one retry (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function lawMissedDayAndRetryAlerts(uptimeMs) { return M.lawMissedDayAndRetryAlerts(uptimeMs); }
/** Story: Hear when the public event catalog stops refreshing / The catalog alerts when its last scan is older than a day and one retry (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function lawNewProcessWaitsForFirstScan(scanAgeMs) { return M.lawNewProcessWaitsForFirstScan(scanAgeMs); }
/** Story: Hear when the review judge stops working or approves too much / The review judge alerts when it cannot run or approves above its qualified rate (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function judgeDownRaises(cannotRun) { return M.judgeDownRaises(cannotRun); }
/** Story: Hear when the review judge stops working or approves too much / The review judge alerts when it cannot run or approves above its qualified rate (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function judgeRateRaises(approved, held, qualified, qualifiedRateBp) { return M.judgeRateRaises(approved, held, qualified, qualifiedRateBp); }
/** Story: Hear when the review judge stops working or approves too much / The review judge alerts when it cannot run or approves above its qualified rate (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function lawFewDecisionsAreQuiet(approved, held, qualifiedRateBp) { return M.lawFewDecisionsAreQuiet(approved, held, qualifiedRateBp); }
/** Story: Hear when the review judge stops working or approves too much / The review judge alerts when it cannot run or approves above its qualified rate (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function lawNoRecordIsQuiet(approved, held, qualifiedRateBp) { return M.lawNoRecordIsQuiet(approved, held, qualifiedRateBp); }
/** Story: Hear when the review judge stops working or approves too much / The review judge alerts when it cannot run or approves above its qualified rate (spec/opsAlertDispatch.md) @throws {never} @throws {never} */
export function lawTenCannotRunIsQuiet(cannotRun) { return M.lawTenCannotRunIsQuiet(cannotRun); }
/** Do the rules allow this event in this state? @throws {never} @throws {never} */
export function enabled(current, event) { return M.enabled(current, event); }
/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} @throws {never} */
export function step(current, event) { return M.step(current, event); }
/** Turn an untrusted value into an event, or undefined if it is not one. Use it wherever events enter the program: the proofs assume whole numbers and plain data, and this is what makes that true. The result is a fresh copy with exactly the fields the event has, so nothing the caller keeps can change it afterwards. @throws {never} @throws {never} */
export function parseEvent(x) { return M.parseEvent(x); }
/** Turn an untrusted value, such as a state loaded from storage, into a state, or undefined if it is not one. It must have exactly the state's shape (no other fields, whole numbers within their declared bounds, sets that hold nothing twice, prototype-free maps) and satisfy every `always` rule. The result is a fresh copy, so nothing the caller keeps can change it afterwards. @throws {never} @throws {never} */
export function parseState(x) { return M.parseState(x); }
const snapshot_frozen_opsAlertDispatch = new WeakSet();
/** @throws {never} */
export function snapshot_opsAlertDispatch(value) {
    if (value === null || typeof value !== "object" || snapshot_frozen_opsAlertDispatch.has(value))
        return value;
    if (!Object.isFrozen(value))
        Object.freeze(value);
    snapshot_frozen_opsAlertDispatch.add(value);
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++)
            snapshot_opsAlertDispatch(value[i]);
    }
    else {
        for (const key of Object.keys(value))
            snapshot_opsAlertDispatch(value[key]);
    }
    return value;
}
function snapshot_copy_opsAlertDispatch(value, seen) {
    if (value === null || typeof value !== "object" || snapshot_frozen_opsAlertDispatch.has(value))
        return value;
    const existing = seen.get(value);
    if (existing !== undefined)
        return existing;
    if (Array.isArray(value)) {
        const copy = new Array(value.length);
        seen.set(value, copy);
        for (let i = 0; i < value.length; i++)
            copy[i] = snapshot_copy_opsAlertDispatch(value[i], seen);
        Object.freeze(copy);
        snapshot_frozen_opsAlertDispatch.add(copy);
        return copy;
    }
    const copy = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
    seen.set(value, copy);
    for (const key of Object.keys(value)) {
        const item = snapshot_copy_opsAlertDispatch(value[key], seen);
        if (key === "__proto__")
            Object.defineProperty(copy, key, { value: item, enumerable: true, configurable: true, writable: true });
        else
            copy[key] = item;
    }
    Object.freeze(copy);
    snapshot_frozen_opsAlertDispatch.add(copy);
    return copy;
}
/** @throws {never} */
export function snapshot_in_opsAlertDispatch(value) {
    if (value === null || typeof value !== "object" || snapshot_frozen_opsAlertDispatch.has(value))
        return value;
    if (!Array.isArray(value)) {
        const keys = Object.keys(value);
        let flat = true;
        for (const key of keys) {
            const item = value[key];
            if (item !== null && typeof item === "object" && !snapshot_frozen_opsAlertDispatch.has(item)) {
                flat = false;
                break;
            }
        }
        if (flat) {
            const copy = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
            for (const key of keys) {
                const item = value[key];
                if (key === "__proto__")
                    Object.defineProperty(copy, key, { value: item, enumerable: true, configurable: true, writable: true });
                else
                    copy[key] = item;
            }
            Object.freeze(copy);
            snapshot_frozen_opsAlertDispatch.add(copy);
            return copy;
        }
    }
    return snapshot_copy_opsAlertDispatch(value, new WeakMap());
}
/** @throws {never} */
export function snapshot_cache_set_opsAlertDispatch(cache, key, raw, state) {
    cache.delete(key);
    cache.set(key, { raw, state });
    if (cache.size > 128) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined)
            cache.delete(oldest);
    }
}
/** @throws {never} */
export function adapter_prove_opsAlertDispatch(state, event) { return adapter_runtime.prove("opsAlertDispatch", state, event); }
/** @throws {never} */
export function adapter_stringify_opsAlertDispatch(value) { return JSON.stringify(value); }
