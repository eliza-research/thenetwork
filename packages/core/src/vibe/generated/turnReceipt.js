// Generated from spec/turnReceipt.md via Vibestack and VibeLang. Run pnpm run spec:sync.
// GENERATED from spec/turnReceipt.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
export const adapter_rules = { "source": "spec/turnReceipt.md", "transitions": { "checkTurn": "Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority", "checkAuthority": "Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority", "readPrevious": "Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority", "checkScope": "Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected", "checkDelivery": "Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected", "recordReceipt": "Story: Record the gateway's delivery result once / Update the turn and the reply history together" }, "guards": { "checkTurn": "Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority", "checkAuthority": "Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority", "readPrevious": "Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority", "checkScope": "Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected", "checkDelivery": "Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected", "recordReceipt": "Story: Record the gateway's delivery result once / Update the turn and the reply history together" }, "schemas": { "ReceiptPhase": "Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority", "TurnReceipt": "Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority" } };
/** Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority (spec/turnReceipt.md) */
export const initial = { phase: "ReadingTurn" };
/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current) {
    return true;
}
/** Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority (spec/turnReceipt.md) @throws {never} */
//@ pure
export function canCheckTurn(receipt) {
    return receipt.phase === "ReadingTurn";
}
/** Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority (spec/turnReceipt.md) @throws {never} */
//@ pure
export function checkTurn(receipt, handled) {
    //@ ensures (inv(receipt) && canCheckTurn(receipt)) ==> stepReceiptNeedsAdmission(receipt, "checkTurn", \result)
    return { phase: handled ? "CheckingAuthority" : "TurnUnavailable" };
}
/** Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority (spec/turnReceipt.md) @throws {never} */
//@ pure
export function canCheckAuthority(receipt) {
    return receipt.phase === "CheckingAuthority";
}
/** Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority (spec/turnReceipt.md) @throws {never} */
//@ pure
export function checkAuthority(receipt, validAuthority) {
    //@ ensures (inv(receipt) && canCheckAuthority(receipt)) ==> stepReceiptNeedsAdmission(receipt, "checkAuthority", \result)
    return { phase: validAuthority ? "CheckingPrevious" : "AuthorityInvalid" };
}
/** Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority (spec/turnReceipt.md) @throws {never} */
//@ pure
export function canReadPrevious(receipt) {
    return receipt.phase === "CheckingPrevious";
}
/** Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority (spec/turnReceipt.md) @throws {never} */
//@ pure
export function readPrevious(receipt, identical, alreadyStored, previouslyUnknown, finalDelivery) {
    //@ ensures (inv(receipt) && canReadPrevious(receipt)) ==> stepReceiptNeedsAdmission(receipt, "readPrevious", \result)
    return identical ? { phase: "Replayed" } : (alreadyStored && !(previouslyUnknown && finalDelivery) ? { phase: "Conflict" } : { phase: "CheckingScope" });
}
/** Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected (spec/turnReceipt.md) @throws {never} */
//@ pure
export function canCheckScope(receipt) {
    return receipt.phase === "CheckingScope";
}
/** Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected (spec/turnReceipt.md) @throws {never} */
//@ pure
export function checkScope(receipt, collectedReplies, orderedIdsMatch, providerIds, history) {
    //@ ensures (inv(receipt) && canCheckScope(receipt)) ==> stepReceiptNeedsAdmission(receipt, "checkScope", \result)
    return !orderedIdsMatch || (!collectedReplies && (providerIds || history)) ? { phase: "ScopeInvalid" } : { phase: collectedReplies ? "CheckingDelivery" : "AwaitingEmptyWrite" };
}
/** Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected (spec/turnReceipt.md) @throws {never} */
//@ pure
export function canCheckDelivery(receipt) {
    return receipt.phase === "CheckingDelivery";
}
/** Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected (spec/turnReceipt.md) @throws {never} */
//@ pure
export function checkDelivery(receipt, accepted, providerIds, history, accountFree) {
    //@ ensures (inv(receipt) && canCheckDelivery(receipt)) ==> stepReceiptNeedsAdmission(receipt, "checkDelivery", \result)
    return (accepted ? providerIds && (history || accountFree) : !history) ? { phase: "AwaitingReplyWrite" } : { phase: "DeliveryInvalid" };
}
/** Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected (spec/turnReceipt.md) @throws {never} */
//@ pure
export function receiptReplyIdsMatch(loadedIds, submittedIds) {
    return equal_turnReceipt(loadedIds, submittedIds);
}
/** Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected (spec/turnReceipt.md) @throws {never} */
//@ pure
export function noHistoryAllowed(accountFree, replyKind, reason, memberAbsent, knownApp) {
    return accountFree && (replyKind === "compliance" || (replyKind === "reply" && reason === "onboarding_asked" && memberAbsent && knownApp));
}
/** Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected (spec/turnReceipt.md) @throws {never} */
//@ pure
export function lawReceiptRequiresExactOrder(firstId, secondId) {
    //@ ensures \result === true
    return !(firstId !== secondId) || !receiptReplyIdsMatch([firstId, secondId], [secondId, firstId]);
}
/** Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected (spec/turnReceipt.md) @throws {never} */
//@ pure
export function lawAccountBoundReceiptNeedsHistory(replyKind, reason, memberAbsent, knownApp) {
    //@ ensures \result === true
    return !noHistoryAllowed(false, replyKind, reason, memberAbsent, knownApp);
}
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} */
//@ pure
export function canRecordReceipt(receipt) {
    return receipt.phase === "AwaitingEmptyWrite" || receipt.phase === "AwaitingReplyWrite";
}
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} */
//@ pure
export function recordReceipt(receipt) {
    //@ ensures (inv(receipt) && canRecordReceipt(receipt)) ==> stepReceiptNeedsAdmission(receipt, "recordReceipt", \result)
    return { phase: "Stored" };
}
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} */
//@ pure
export function receiptAccepted(delivery) {
    return delivery === "accepted";
}
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} */
//@ pure
export function bindReplyParents(delivery, replyCount, providerCount) {
    return receiptAccepted(delivery) && replyCount === 1 && providerCount > 0;
}
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} */
//@ pure
export function lawAmbiguousReceiptHasNoParent(delivery, replyCount, providerCount) {
    //@ ensures \result === true
    return !(!receiptAccepted(delivery) || replyCount !== 1 || providerCount <= 0) || !bindReplyParents(delivery, replyCount, providerCount);
}
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} */
//@ pure
export function lawAcceptedSingleReplyKeepsParent(providerCount) {
    //@ ensures \result === true
    return !(providerCount > 0) || bindReplyParents("accepted", 1, providerCount);
}
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} */
//@ pure
export function receiptFinal(delivery) {
    return receiptAccepted(delivery) || delivery === "rejected";
}
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} */
//@ pure
export function receiptMessageStatus(delivery) {
    return receiptAccepted(delivery) ? "sent" : (delivery === "unknown" ? "send_unknown" : "refused_gateway");
}
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} */
//@ pure
export function stepReceiptNeedsAdmission(before, via, after) {
    return !(after.phase === "Stored") || (via === "recordReceipt" && canRecordReceipt(before));
}
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} */
//@ pure
export function sometimesCanStoreReceipt(receipt) {
    return receipt.phase === "Stored";
}
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} */
//@ pure
export function sometimesCanReplayReceipt(receipt) {
    return receipt.phase === "Replayed";
}
function adapter_field_turnReceipt(record, key) {
    const property = Object.getOwnPropertyDescriptor(record, key);
    return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}
/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current, event) {
    if (event.type === "checkTurn")
        return canCheckTurn(current);
    if (event.type === "checkAuthority")
        return canCheckAuthority(current);
    if (event.type === "readPrevious")
        return canReadPrevious(current);
    if (event.type === "checkScope")
        return canCheckScope(current);
    if (event.type === "checkDelivery")
        return canCheckDelivery(current);
    if (event.type === "recordReceipt")
        return canRecordReceipt(current);
    return false;
}
/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current, event) {
    //@ requires inv(current)
    //@ ensures inv(\result)
    if (event.type === "checkTurn")
        return canCheckTurn(current) ? checkTurn(current, event.handled) : current;
    if (event.type === "checkAuthority")
        return canCheckAuthority(current) ? checkAuthority(current, event.validAuthority) : current;
    if (event.type === "readPrevious")
        return canReadPrevious(current) ? readPrevious(current, event.identical, event.alreadyStored, event.previouslyUnknown, event.finalDelivery) : current;
    if (event.type === "checkScope")
        return canCheckScope(current) ? checkScope(current, event.collectedReplies, event.orderedIdsMatch, event.providerIds, event.history) : current;
    if (event.type === "checkDelivery")
        return canCheckDelivery(current) ? checkDelivery(current, event.accepted, event.providerIds, event.history, event.accountFree) : current;
    if (event.type === "recordReceipt")
        return canRecordReceipt(current) ? recordReceipt(current) : current;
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
        if (type === "checkTurn") {
            const r0 = Object.hasOwn(raw, "handled") ? raw["handled"] : undefined;
            const p0 = typeof r0 === "boolean" ? r0 : undefined;
            if (p0 === undefined)
                return undefined;
            return { type: "checkTurn", handled: p0 };
        }
        if (type === "checkAuthority") {
            const r0 = Object.hasOwn(raw, "validAuthority") ? raw["validAuthority"] : undefined;
            const p0 = typeof r0 === "boolean" ? r0 : undefined;
            if (p0 === undefined)
                return undefined;
            return { type: "checkAuthority", validAuthority: p0 };
        }
        if (type === "readPrevious") {
            const r0 = Object.hasOwn(raw, "identical") ? raw["identical"] : undefined;
            const p0 = typeof r0 === "boolean" ? r0 : undefined;
            if (p0 === undefined)
                return undefined;
            const r1 = Object.hasOwn(raw, "alreadyStored") ? raw["alreadyStored"] : undefined;
            const p1 = typeof r1 === "boolean" ? r1 : undefined;
            if (p1 === undefined)
                return undefined;
            const r2 = Object.hasOwn(raw, "previouslyUnknown") ? raw["previouslyUnknown"] : undefined;
            const p2 = typeof r2 === "boolean" ? r2 : undefined;
            if (p2 === undefined)
                return undefined;
            const r3 = Object.hasOwn(raw, "finalDelivery") ? raw["finalDelivery"] : undefined;
            const p3 = typeof r3 === "boolean" ? r3 : undefined;
            if (p3 === undefined)
                return undefined;
            return { type: "readPrevious", identical: p0, alreadyStored: p1, previouslyUnknown: p2, finalDelivery: p3 };
        }
        if (type === "checkScope") {
            const r0 = Object.hasOwn(raw, "collectedReplies") ? raw["collectedReplies"] : undefined;
            const p0 = typeof r0 === "boolean" ? r0 : undefined;
            if (p0 === undefined)
                return undefined;
            const r1 = Object.hasOwn(raw, "orderedIdsMatch") ? raw["orderedIdsMatch"] : undefined;
            const p1 = typeof r1 === "boolean" ? r1 : undefined;
            if (p1 === undefined)
                return undefined;
            const r2 = Object.hasOwn(raw, "providerIds") ? raw["providerIds"] : undefined;
            const p2 = typeof r2 === "boolean" ? r2 : undefined;
            if (p2 === undefined)
                return undefined;
            const r3 = Object.hasOwn(raw, "history") ? raw["history"] : undefined;
            const p3 = typeof r3 === "boolean" ? r3 : undefined;
            if (p3 === undefined)
                return undefined;
            return { type: "checkScope", collectedReplies: p0, orderedIdsMatch: p1, providerIds: p2, history: p3 };
        }
        if (type === "checkDelivery") {
            const r0 = Object.hasOwn(raw, "accepted") ? raw["accepted"] : undefined;
            const p0 = typeof r0 === "boolean" ? r0 : undefined;
            if (p0 === undefined)
                return undefined;
            const r1 = Object.hasOwn(raw, "providerIds") ? raw["providerIds"] : undefined;
            const p1 = typeof r1 === "boolean" ? r1 : undefined;
            if (p1 === undefined)
                return undefined;
            const r2 = Object.hasOwn(raw, "history") ? raw["history"] : undefined;
            const p2 = typeof r2 === "boolean" ? r2 : undefined;
            if (p2 === undefined)
                return undefined;
            const r3 = Object.hasOwn(raw, "accountFree") ? raw["accountFree"] : undefined;
            const p3 = typeof r3 === "boolean" ? r3 : undefined;
            if (p3 === undefined)
                return undefined;
            return { type: "checkDelivery", accepted: p0, providerIds: p1, history: p2, accountFree: p3 };
        }
        if (type === "recordReceipt")
            return { type: "recordReceipt" };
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
        const parse_TurnReceipt = (v) => { if (typeof v !== "object" || v === null || Array.isArray(v))
            return undefined; const o0 = v; if (Reflect.ownKeys(o0).length !== 1)
            return undefined; const f0_r0 = adapter_field_turnReceipt(o0, "phase"); const f0_v0 = (f0_r0 === "ReadingTurn" || f0_r0 === "CheckingAuthority" || f0_r0 === "CheckingPrevious" || f0_r0 === "CheckingScope" || f0_r0 === "CheckingDelivery" || f0_r0 === "AwaitingEmptyWrite" || f0_r0 === "AwaitingReplyWrite" || f0_r0 === "Stored" || f0_r0 === "Replayed" || f0_r0 === "TurnUnavailable" || f0_r0 === "AuthorityInvalid" || f0_r0 === "Conflict" || f0_r0 === "ScopeInvalid" || f0_r0 === "DeliveryInvalid") ? f0_r0 : undefined; if (f0_v0 === undefined)
            return undefined; return { phase: f0_v0 }; };
        const parsed = parse_TurnReceipt(x);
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
/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set). @throws {never} */
export function equal_turnReceipt(a, b) {
    if (a === b)
        return true;
    if (typeof a !== "object" || typeof b !== "object" || a === null || b === null)
        return false;
    if (Array.isArray(a)) {
        if (!Array.isArray(b) || a.length !== b.length)
            return false;
        for (let i = 0; i < a.length; i++)
            if (!equal_turnReceipt(a[i], b[i]))
                return false;
        return true;
    }
    if (Array.isArray(b))
        return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length
        && keys.every((k) => Object.hasOwn(b, k) && equal_turnReceipt(a[k], b[k]));
}
