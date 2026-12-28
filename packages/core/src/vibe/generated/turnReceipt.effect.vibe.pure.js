// Generated from spec/turnReceipt.md via Vibestack and VibeLang. Run pnpm run spec:sync.
import * as M from "./turnReceipt.js";
import * as adapter_runtime from "./_machine.js";
/** @throws {never} */
export const adapter_rules = M.adapter_rules;
/** Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority (spec/turnReceipt.md) @throws {never} */
export const initial = M.initial;
/** Every `always` rule at once. Holds initially and after every transition. @throws {never} @throws {never} */
export function inv(current) { return M.inv(current); }
/** Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority (spec/turnReceipt.md) @throws {never} @throws {never} */
export function canCheckTurn(receipt) { return M.canCheckTurn(receipt); }
/** Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority (spec/turnReceipt.md) @throws {never} @throws {never} */
export function checkTurn(receipt, handled) { return M.checkTurn(receipt, handled); }
/** Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority (spec/turnReceipt.md) @throws {never} @throws {never} */
export function canCheckAuthority(receipt) { return M.canCheckAuthority(receipt); }
/** Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority (spec/turnReceipt.md) @throws {never} @throws {never} */
export function checkAuthority(receipt, validAuthority) { return M.checkAuthority(receipt, validAuthority); }
/** Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority (spec/turnReceipt.md) @throws {never} @throws {never} */
export function canReadPrevious(receipt) { return M.canReadPrevious(receipt); }
/** Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority (spec/turnReceipt.md) @throws {never} @throws {never} */
export function readPrevious(receipt, identical, alreadyStored, previouslyUnknown, finalDelivery) { return M.readPrevious(receipt, identical, alreadyStored, previouslyUnknown, finalDelivery); }
/** Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected (spec/turnReceipt.md) @throws {never} @throws {never} */
export function canCheckScope(receipt) { return M.canCheckScope(receipt); }
/** Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected (spec/turnReceipt.md) @throws {never} @throws {never} */
export function checkScope(receipt, collectedReplies, orderedIdsMatch, providerIds, history) { return M.checkScope(receipt, collectedReplies, orderedIdsMatch, providerIds, history); }
/** Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected (spec/turnReceipt.md) @throws {never} @throws {never} */
export function canCheckDelivery(receipt) { return M.canCheckDelivery(receipt); }
/** Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected (spec/turnReceipt.md) @throws {never} @throws {never} */
export function checkDelivery(receipt, accepted, providerIds, history, accountFree) { return M.checkDelivery(receipt, accepted, providerIds, history, accountFree); }
/** Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected (spec/turnReceipt.md) @throws {never} @throws {never} */
export function receiptReplyIdsMatch(loadedIds, submittedIds) { return M.receiptReplyIdsMatch(loadedIds, submittedIds); }
/** Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected (spec/turnReceipt.md) @throws {never} @throws {never} */
export function noHistoryAllowed(accountFree, replyKind, reason, memberAbsent, knownApp) { return M.noHistoryAllowed(accountFree, replyKind, reason, memberAbsent, knownApp); }
/** Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected (spec/turnReceipt.md) @throws {never} @throws {never} */
export function lawReceiptRequiresExactOrder(firstId, secondId) { return M.lawReceiptRequiresExactOrder(firstId, secondId); }
/** Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected (spec/turnReceipt.md) @throws {never} @throws {never} */
export function lawAccountBoundReceiptNeedsHistory(replyKind, reason, memberAbsent, knownApp) { return M.lawAccountBoundReceiptNeedsHistory(replyKind, reason, memberAbsent, knownApp); }
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} @throws {never} */
export function canRecordReceipt(receipt) { return M.canRecordReceipt(receipt); }
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} @throws {never} */
export function recordReceipt(receipt) { return M.recordReceipt(receipt); }
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} @throws {never} */
export function receiptAccepted(delivery) { return M.receiptAccepted(delivery); }
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} @throws {never} */
export function bindReplyParents(delivery, replyCount, providerCount) { return M.bindReplyParents(delivery, replyCount, providerCount); }
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} @throws {never} */
export function lawAmbiguousReceiptHasNoParent(delivery, replyCount, providerCount) { return M.lawAmbiguousReceiptHasNoParent(delivery, replyCount, providerCount); }
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} @throws {never} */
export function lawAcceptedSingleReplyKeepsParent(providerCount) { return M.lawAcceptedSingleReplyKeepsParent(providerCount); }
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} @throws {never} */
export function receiptFinal(delivery) { return M.receiptFinal(delivery); }
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} @throws {never} */
export function receiptMessageStatus(delivery) { return M.receiptMessageStatus(delivery); }
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} @throws {never} */
export function stepReceiptNeedsAdmission(before, via, after) { return M.stepReceiptNeedsAdmission(before, via, after); }
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} @throws {never} */
export function sometimesCanStoreReceipt(receipt) { return M.sometimesCanStoreReceipt(receipt); }
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} @throws {never} */
export function sometimesCanReplayReceipt(receipt) { return M.sometimesCanReplayReceipt(receipt); }
/** Do the rules allow this event in this state? @throws {never} @throws {never} */
export function enabled(current, event) { return M.enabled(current, event); }
/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} @throws {never} */
export function step(current, event) { return M.step(current, event); }
/** Turn an untrusted value into an event, or undefined if it is not one. Use it wherever events enter the program: the proofs assume whole numbers and plain data, and this is what makes that true. The result is a fresh copy with exactly the fields the event has, so nothing the caller keeps can change it afterwards. @throws {never} @throws {never} */
export function parseEvent(x) { return M.parseEvent(x); }
/** Turn an untrusted value, such as a state loaded from storage, into a state, or undefined if it is not one. It must have exactly the state's shape (no other fields, whole numbers within their declared bounds, sets that hold nothing twice, prototype-free maps) and satisfy every `always` rule. The result is a fresh copy, so nothing the caller keeps can change it afterwards. @throws {never} @throws {never} */
export function parseState(x) { return M.parseState(x); }
const snapshot_frozen_turnReceipt = new WeakSet();
/** @throws {never} */
export function snapshot_turnReceipt(value) {
    if (value === null || typeof value !== "object" || snapshot_frozen_turnReceipt.has(value))
        return value;
    if (!Object.isFrozen(value))
        Object.freeze(value);
    snapshot_frozen_turnReceipt.add(value);
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++)
            snapshot_turnReceipt(value[i]);
    }
    else {
        for (const key of Object.keys(value))
            snapshot_turnReceipt(value[key]);
    }
    return value;
}
function snapshot_copy_turnReceipt(value, seen) {
    if (value === null || typeof value !== "object" || snapshot_frozen_turnReceipt.has(value))
        return value;
    const existing = seen.get(value);
    if (existing !== undefined)
        return existing;
    if (Array.isArray(value)) {
        const copy = new Array(value.length);
        seen.set(value, copy);
        for (let i = 0; i < value.length; i++)
            copy[i] = snapshot_copy_turnReceipt(value[i], seen);
        Object.freeze(copy);
        snapshot_frozen_turnReceipt.add(copy);
        return copy;
    }
    const copy = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
    seen.set(value, copy);
    for (const key of Object.keys(value)) {
        const item = snapshot_copy_turnReceipt(value[key], seen);
        if (key === "__proto__")
            Object.defineProperty(copy, key, { value: item, enumerable: true, configurable: true, writable: true });
        else
            copy[key] = item;
    }
    Object.freeze(copy);
    snapshot_frozen_turnReceipt.add(copy);
    return copy;
}
/** @throws {never} */
export function snapshot_in_turnReceipt(value) {
    if (value === null || typeof value !== "object" || snapshot_frozen_turnReceipt.has(value))
        return value;
    if (!Array.isArray(value)) {
        const keys = Object.keys(value);
        let flat = true;
        for (const key of keys) {
            const item = value[key];
            if (item !== null && typeof item === "object" && !snapshot_frozen_turnReceipt.has(item)) {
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
            snapshot_frozen_turnReceipt.add(copy);
            return copy;
        }
    }
    return snapshot_copy_turnReceipt(value, new WeakMap());
}
/** @throws {never} */
export function snapshot_cache_set_turnReceipt(cache, key, raw, state) {
    cache.delete(key);
    cache.set(key, { raw, state });
    if (cache.size > 128) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined)
            cache.delete(oldest);
    }
}
/** @throws {never} */
export function adapter_prove_turnReceipt(state, event) { return adapter_runtime.prove("turnReceipt", state, event); }
/** @throws {never} */
export function adapter_stringify_turnReceipt(value) { return JSON.stringify(value); }
