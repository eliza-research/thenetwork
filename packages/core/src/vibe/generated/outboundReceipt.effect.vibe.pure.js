// Generated from spec/outboundReceipt.md via Vibestack and VibeLang. Run pnpm run spec:sync.
import * as M from "./outboundReceipt.js";
import * as adapter_runtime from "./_machine.js";
/** @throws {never} */
export const adapter_rules = M.adapter_rules;
/** Story: Know whether a queued message reached the provider / A provider receipt advances through acceptance, send, delivery, and read (spec/outboundReceipt.md) @throws {never} */
export const initial = M.initial;
/** Every `always` rule at once. Holds initially and after every transition. @throws {never} @throws {never} */
export function inv(current) { return M.inv(current); }
/** Story: Know whether a queued message reached the provider / A provider receipt advances through acceptance, send, delivery, and read (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function receiptRank(phase) { return M.receiptRank(phase); }
/** Story: Know whether a queued message reached the provider / A provider receipt advances through acceptance, send, delivery, and read (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function canRecordAcceptance(outbound, providerPhase) { return M.canRecordAcceptance(outbound, providerPhase); }
/** Story: Know whether a queued message reached the provider / A provider receipt advances through acceptance, send, delivery, and read (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function recordAcceptance(outbound, providerPhase) { return M.recordAcceptance(outbound, providerPhase); }
/** Story: Know whether a queued message reached the provider / A provider receipt advances through acceptance, send, delivery, and read (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function canApplyReceipt(outbound, providerPhase) { return M.canApplyReceipt(outbound, providerPhase); }
/** Story: Know whether a queued message reached the provider / A provider receipt advances through acceptance, send, delivery, and read (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function applyReceipt(outbound, providerPhase) { return M.applyReceipt(outbound, providerPhase); }
/** Story: Know whether a queued message reached the provider / A provider receipt advances through acceptance, send, delivery, and read (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function stepReceiptsDoNotRegress(before, via, after) { return M.stepReceiptsDoNotRegress(before, via, after); }
/** Story: Know whether a queued message reached the provider / A provider receipt advances through acceptance, send, delivery, and read (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function lawDeliveredIgnoresFailure(phase) { return M.lawDeliveredIgnoresFailure(phase); }
/** Story: Know whether a queued message reached the provider / A terminal receipt preserves the recipient cap after payload erasure (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function keepScrubbedRecipientCount(phase, nonmember, hadAddress, windowOpen) { return M.keepScrubbedRecipientCount(phase, nonmember, hadAddress, windowOpen); }
/** Story: Know whether a queued message reached the provider / A terminal receipt preserves the recipient cap after payload erasure (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function lawFailedReceiptHasNoScrubbedRecipientCount(nonmember, hadAddress, windowOpen) { return M.lawFailedReceiptHasNoScrubbedRecipientCount(nonmember, hadAddress, windowOpen); }
/** Story: Know whether a queued message reached the provider / A terminal receipt preserves the recipient cap after payload erasure (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function lawScrubbedRecipientCountRequiresOpenWindow(phase, nonmember, hadAddress) { return M.lawScrubbedRecipientCountRequiresOpenWindow(phase, nonmember, hadAddress); }
/** Story: Know whether a queued message reached the provider / An uncertain send waits for a receipt instead of sending again (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function canHoldUnrecordedReceipt(outbound) { return M.canHoldUnrecordedReceipt(outbound); }
/** Story: Know whether a queued message reached the provider / An uncertain send waits for a receipt instead of sending again (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function holdUnrecordedReceipt(outbound) { return M.holdUnrecordedReceipt(outbound); }
/** Story: Know whether a queued message reached the provider / An uncertain send waits for a receipt instead of sending again (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function stepUnrecordedReceiptWaits(before, via, after) { return M.stepUnrecordedReceiptWaits(before, via, after); }
/** Story: Know whether a queued message reached the provider / An uncertain send waits for a receipt instead of sending again (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function canConfirmNeverAdmitted(outbound, neverAdmitted) { return M.canConfirmNeverAdmitted(outbound, neverAdmitted); }
/** Story: Know whether a queued message reached the provider / An uncertain send waits for a receipt instead of sending again (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function confirmNeverAdmitted(outbound, neverAdmitted) { return M.confirmNeverAdmitted(outbound, neverAdmitted); }
/** Story: Know whether a queued message reached the provider / An uncertain send waits for a receipt instead of sending again (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function canExpireUnknown(outbound, pastLimit) { return M.canExpireUnknown(outbound, pastLimit); }
/** Story: Know whether a queued message reached the provider / An uncertain send waits for a receipt instead of sending again (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function expireUnknown(outbound, pastLimit) { return M.expireUnknown(outbound, pastLimit); }
/** Story: Know whether a queued message reached the provider / An uncertain send waits for a receipt instead of sending again (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function sometimesCanCheckUnknown(outbound) { return M.sometimesCanCheckUnknown(outbound); }
/** Story: Know whether a queued message reached the provider / An uncertain send waits for a receipt instead of sending again (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function sometimesCanRead(outbound) { return M.sometimesCanRead(outbound); }
/** Story: Know whether a queued message reached the provider / A provider failure either waits or ends the send (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function canRecordProviderError(outbound) { return M.canRecordProviderError(outbound); }
/** Story: Know whether a queued message reached the provider / A provider failure either waits or ends the send (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function recordProviderError(outbound, failure, hasAttemptsLeft) { return M.recordProviderError(outbound, failure, hasAttemptsLeft); }
/** Story: Know whether a queued message reached the provider / A provider failure either waits or ends the send (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function lawAnUnknownResultDoesNotRetry(hasAttemptsLeft) { return M.lawAnUnknownResultDoesNotRetry(hasAttemptsLeft); }
/** Story: Know whether a queued message reached the provider / A send that may have reached the person keeps its person-cap slot (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function returnsPersonSlot(phase) { return M.returnsPersonSlot(phase); }
/** Story: Know whether a queued message reached the provider / A send that may have reached the person keeps its person-cap slot (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function lawUncertainSendKeepsSlot(phase) { return M.lawUncertainSendKeepsSlot(phase); }
/** Story: Know whether a queued message reached the provider / An acceptance records a send time only for a send that went out (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function acceptanceRecordsSend(phase) { return M.acceptanceRecordsSend(phase); }
/** Story: Know whether a queued message reached the provider / An acceptance records a send time only for a send that went out (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function acceptanceEndsRow(phase, receiptOwner, member) { return M.acceptanceEndsRow(phase, receiptOwner, member); }
/** Story: Know whether a queued message reached the provider / An acceptance records a send time only for a send that went out (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function lawFailedAcceptanceRecordsNoSend(phase) { return M.lawFailedAcceptanceRecordsNoSend(phase); }
/** Story: Know whether a queued message reached the provider / An acceptance records a send time only for a send that went out (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function lawReceiptOwnerEndsNonMemberRow(phase) { return M.lawReceiptOwnerEndsNonMemberRow(phase); }
/** Story: Know whether a queued message reached the provider / An acceptance records a send time only for a send that went out (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function keepAcceptedRecipientCount(phase, receiptOwner, nonmember, hadAddress, windowOpen) { return M.keepAcceptedRecipientCount(phase, receiptOwner, nonmember, hadAddress, windowOpen); }
/** Story: Know whether a queued message reached the provider / An acceptance records a send time only for a send that went out (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function lawReceiptOwnerAcceptanceKeepsRecipientCount(phase) { return M.lawReceiptOwnerAcceptanceKeepsRecipientCount(phase); }
/** Story: Know whether a queued message reached the provider / An acceptance records a send time only for a send that went out (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function lawFailedAcceptanceHasNoRecipientCount(receiptOwner, nonmember, hadAddress, windowOpen) { return M.lawFailedAcceptanceHasNoRecipientCount(receiptOwner, nonmember, hadAddress, windowOpen); }
/** Story: Know whether a queued message reached the provider / A gateway reply with no final receipt ends after the receipt deadline (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function gatewayReplyPhase(pastLimit) { return M.gatewayReplyPhase(pastLimit); }
/** Story: Know whether a queued message reached the provider / A gateway reply with no final receipt ends after the receipt deadline (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function gatewayReceiptApplies(replyStatus, delivery) { return M.gatewayReceiptApplies(replyStatus, delivery); }
/** Story: Know whether a queued message reached the provider / A gateway reply with no final receipt ends after the receipt deadline (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function gatewayReplySendTime(replyStatus, collectedAt, receivedAt) { return M.gatewayReplySendTime(replyStatus, collectedAt, receivedAt); }
/** Story: Know whether a queued message reached the provider / A gateway reply with no final receipt ends after the receipt deadline (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function lawExpiredReplySendsAtCollection(replyStatus, collectedAt, receivedAt) { return M.lawExpiredReplySendsAtCollection(replyStatus, collectedAt, receivedAt); }
/** Story: Know whether a queued message reached the provider / A gateway reply with no final receipt ends after the receipt deadline (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function lawReplySendTimeNotAfterReceipt(replyStatus, collectedAt, receivedAt) { return M.lawReplySendTimeNotAfterReceipt(replyStatus, collectedAt, receivedAt); }
/** Story: Know whether a queued message reached the provider / A gateway reply with no final receipt ends after the receipt deadline (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function lawLateUnknownReceiptKeepsExpiredReply(replyStatus) { return M.lawLateUnknownReceiptKeepsExpiredReply(replyStatus); }
/** Story: Know whether a queued message reached the provider / A gateway reply with no final receipt ends after the receipt deadline (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function lawGatewayReceiptNeverChangesAFinalReply(delivery) { return M.lawGatewayReceiptNeverChangesAFinalReply(delivery); }
/** Story: Know whether a queued message reached the provider / A gateway reply with no final receipt ends after the receipt deadline (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function lawLateFinalReceiptEndsAnExpiredReply(delivery) { return M.lawLateFinalReceiptEndsAnExpiredReply(delivery); }
/** Story: Know whether a queued message reached the provider / A gateway reply with no final receipt ends after the receipt deadline (spec/outboundReceipt.md) @throws {never} @throws {never} */
export function lawExpiredGatewayReplyKeepsSlot(pastLimit) { return M.lawExpiredGatewayReplyKeepsSlot(pastLimit); }
/** Do the rules allow this event in this state? @throws {never} @throws {never} */
export function enabled(current, event) { return M.enabled(current, event); }
/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} @throws {never} */
export function step(current, event) { return M.step(current, event); }
/** Turn an untrusted value into an event, or undefined if it is not one. Use it wherever events enter the program: the proofs assume whole numbers and plain data, and this is what makes that true. The result is a fresh copy with exactly the fields the event has, so nothing the caller keeps can change it afterwards. @throws {never} @throws {never} */
export function parseEvent(x) { return M.parseEvent(x); }
/** Turn an untrusted value, such as a state loaded from storage, into a state, or undefined if it is not one. It must have exactly the state's shape (no other fields, whole numbers within their declared bounds, sets that hold nothing twice, prototype-free maps) and satisfy every `always` rule. The result is a fresh copy, so nothing the caller keeps can change it afterwards. @throws {never} @throws {never} */
export function parseState(x) { return M.parseState(x); }
const snapshot_frozen_outboundReceipt = new WeakSet();
/** @throws {never} */
export function snapshot_outboundReceipt(value) {
    if (value === null || typeof value !== "object" || snapshot_frozen_outboundReceipt.has(value))
        return value;
    if (!Object.isFrozen(value))
        Object.freeze(value);
    snapshot_frozen_outboundReceipt.add(value);
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++)
            snapshot_outboundReceipt(value[i]);
    }
    else {
        for (const key of Object.keys(value))
            snapshot_outboundReceipt(value[key]);
    }
    return value;
}
function snapshot_copy_outboundReceipt(value, seen) {
    if (value === null || typeof value !== "object" || snapshot_frozen_outboundReceipt.has(value))
        return value;
    const existing = seen.get(value);
    if (existing !== undefined)
        return existing;
    if (Array.isArray(value)) {
        const copy = new Array(value.length);
        seen.set(value, copy);
        for (let i = 0; i < value.length; i++)
            copy[i] = snapshot_copy_outboundReceipt(value[i], seen);
        Object.freeze(copy);
        snapshot_frozen_outboundReceipt.add(copy);
        return copy;
    }
    const copy = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
    seen.set(value, copy);
    for (const key of Object.keys(value)) {
        const item = snapshot_copy_outboundReceipt(value[key], seen);
        if (key === "__proto__")
            Object.defineProperty(copy, key, { value: item, enumerable: true, configurable: true, writable: true });
        else
            copy[key] = item;
    }
    Object.freeze(copy);
    snapshot_frozen_outboundReceipt.add(copy);
    return copy;
}
/** @throws {never} */
export function snapshot_in_outboundReceipt(value) {
    if (value === null || typeof value !== "object" || snapshot_frozen_outboundReceipt.has(value))
        return value;
    if (!Array.isArray(value)) {
        const keys = Object.keys(value);
        let flat = true;
        for (const key of keys) {
            const item = value[key];
            if (item !== null && typeof item === "object" && !snapshot_frozen_outboundReceipt.has(item)) {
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
            snapshot_frozen_outboundReceipt.add(copy);
            return copy;
        }
    }
    return snapshot_copy_outboundReceipt(value, new WeakMap());
}
/** @throws {never} */
export function snapshot_cache_set_outboundReceipt(cache, key, raw, state) {
    cache.delete(key);
    cache.set(key, { raw, state });
    if (cache.size > 128) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined)
            cache.delete(oldest);
    }
}
/** @throws {never} */
export function adapter_prove_outboundReceipt(state, event) { return adapter_runtime.prove("outboundReceipt", state, event); }
/** @throws {never} */
export function adapter_stringify_outboundReceipt(value) { return JSON.stringify(value); }
