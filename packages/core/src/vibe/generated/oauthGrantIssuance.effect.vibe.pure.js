// Generated from spec/oauthGrantIssuance.md via Vibestack and VibeLang. Run pnpm run spec:sync.
import * as M from "./oauthGrantIssuance.js";
import * as adapter_runtime from "./_machine.js";
/** @throws {never} */
export const adapter_rules = M.adapter_rules;
/** Story: Connect my agent after I approve access / An expired request cannot begin issuance (spec/oauthGrantIssuance.md) @throws {never} */
export const initial = M.initial;
/** Story: Connect my agent after I approve access / Locked approval must still match the owner and both deadlines (spec/oauthGrantIssuance.md) @throws {never} */
export const eligibleApproval = M.eligibleApproval;
/** Every `always` rule at once. Holds initially and after every transition. @throws {never} @throws {never} */
export function inv(current) { return M.inv(current); }
/** Story: Connect my agent after I approve access / An expired request cannot begin issuance (spec/oauthGrantIssuance.md) @throws {never} @throws {never} */
export function requestIsLive(asOf, expiresAt) { return M.requestIsLive(asOf, expiresAt); }
/** Story: Connect my agent after I approve access / An expired request cannot begin issuance (spec/oauthGrantIssuance.md) @throws {never} @throws {never} */
export function canBeginApproval(issuance) { return M.canBeginApproval(issuance); }
/** Story: Connect my agent after I approve access / An expired request cannot begin issuance (spec/oauthGrantIssuance.md) @throws {never} @throws {never} */
export function beginApproval(issuance, requestLive) { return M.beginApproval(issuance, requestLive); }
/** Story: Connect my agent after I approve access / An expired request cannot begin issuance (spec/oauthGrantIssuance.md) @throws {never} @throws {never} */
export function lawDeadlineExcludesExpiry(expiresAt) { return M.lawDeadlineExcludesExpiry(expiresAt); }
/** Story: Connect my agent after I approve access / Authority is checked before the consent request is locked (spec/oauthGrantIssuance.md) @throws {never} @throws {never} */
export function canCheckGrantAuthority(issuance) { return M.canCheckGrantAuthority(issuance); }
/** Story: Connect my agent after I approve access / Authority is checked before the consent request is locked (spec/oauthGrantIssuance.md) @throws {never} @throws {never} */
export function checkGrantAuthority(issuance, authority) { return M.checkGrantAuthority(issuance, authority); }
/** Story: Connect my agent after I approve access / Locked approval must still match the owner and both deadlines (spec/oauthGrantIssuance.md) @throws {never} @throws {never} */
export function canCheckLockedApproval(issuance) { return M.canCheckLockedApproval(issuance); }
/** Story: Connect my agent after I approve access / Locked approval must still match the owner and both deadlines (spec/oauthGrantIssuance.md) @throws {never} @throws {never} */
export function checkLockedApproval(issuance, approval) { return M.checkLockedApproval(issuance, approval); }
/** Story: Connect my agent after I approve access / A successful response follows one atomic commit (spec/oauthGrantIssuance.md) @throws {never} @throws {never} */
export function canRecordCommit(issuance, committed) { return M.canRecordCommit(issuance, committed); }
/** Story: Connect my agent after I approve access / A successful response follows one atomic commit (spec/oauthGrantIssuance.md) @throws {never} @throws {never} */
export function recordCommit(issuance, committed) { return M.recordCommit(issuance, committed); }
/** Story: Connect my agent after I approve access / A successful response follows one atomic commit (spec/oauthGrantIssuance.md) @throws {never} @throws {never} */
export function canRecordStorageFailure(issuance) { return M.canRecordStorageFailure(issuance); }
/** Story: Connect my agent after I approve access / A successful response follows one atomic commit (spec/oauthGrantIssuance.md) @throws {never} @throws {never} */
export function recordStorageFailure(issuance) { return M.recordStorageFailure(issuance); }
/** Story: Connect my agent after I approve access / A successful response follows one atomic commit (spec/oauthGrantIssuance.md) @throws {never} @throws {never} */
export function stepIssuanceFollowsCommit(before, via, after) { return M.stepIssuanceFollowsCommit(before, via, after); }
/** Story: Connect my agent after I approve access / A successful response follows one atomic commit (spec/oauthGrantIssuance.md) @throws {never} @throws {never} */
export function sometimesRetriesIssuance(issuance) { return M.sometimesRetriesIssuance(issuance); }
/** Story: Connect my agent after I approve access / An issued grant had current authority, owner and deadlines (spec/oauthGrantIssuance.md) @throws {never} @throws {never} */
export function alwaysIssuanceRequiresCurrentApproval(issuance) { return M.alwaysIssuanceRequiresCurrentApproval(issuance); }
/** Story: Connect my agent after I approve access / An issued grant had current authority, owner and deadlines (spec/oauthGrantIssuance.md) @throws {never} @throws {never} */
export function sometimesIssuesGrant(issuance) { return M.sometimesIssuesGrant(issuance); }
/** Story: Connect my agent after I approve access / An issued grant had current authority, owner and deadlines (spec/oauthGrantIssuance.md) @throws {never} @throws {never} */
export function sometimesRetriesAuthority(issuance) { return M.sometimesRetriesAuthority(issuance); }
/** Story: Connect my agent after I approve access / An issued grant had current authority, owner and deadlines (spec/oauthGrantIssuance.md) @throws {never} @throws {never} */
export function sometimesDeniesAuthority(issuance) { return M.sometimesDeniesAuthority(issuance); }
/** Story: Connect my agent after I approve access / An issued grant had current authority, owner and deadlines (spec/oauthGrantIssuance.md) @throws {never} @throws {never} */
export function sometimesExpiresApproval(issuance) { return M.sometimesExpiresApproval(issuance); }
/** Do the rules allow this event in this state? @throws {never} @throws {never} */
export function enabled(current, event) { return M.enabled(current, event); }
/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} @throws {never} */
export function step(current, event) { return M.step(current, event); }
/** Turn an untrusted value into an event, or undefined if it is not one. Use it wherever events enter the program: the proofs assume whole numbers and plain data, and this is what makes that true. The result is a fresh copy with exactly the fields the event has, so nothing the caller keeps can change it afterwards. @throws {never} @throws {never} */
export function parseEvent(x) { return M.parseEvent(x); }
/** Turn an untrusted value, such as a state loaded from storage, into a state, or undefined if it is not one. It must have exactly the state's shape (no other fields, whole numbers within their declared bounds, sets that hold nothing twice, prototype-free maps) and satisfy every `always` rule. The result is a fresh copy, so nothing the caller keeps can change it afterwards. @throws {never} @throws {never} */
export function parseState(x) { return M.parseState(x); }
const snapshot_frozen_oauthGrantIssuance = new WeakSet();
/** @throws {never} */
export function snapshot_oauthGrantIssuance(value) {
    if (value === null || typeof value !== "object" || snapshot_frozen_oauthGrantIssuance.has(value))
        return value;
    if (!Object.isFrozen(value))
        Object.freeze(value);
    snapshot_frozen_oauthGrantIssuance.add(value);
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++)
            snapshot_oauthGrantIssuance(value[i]);
    }
    else {
        for (const key of Object.keys(value))
            snapshot_oauthGrantIssuance(value[key]);
    }
    return value;
}
function snapshot_copy_oauthGrantIssuance(value, seen) {
    if (value === null || typeof value !== "object" || snapshot_frozen_oauthGrantIssuance.has(value))
        return value;
    const existing = seen.get(value);
    if (existing !== undefined)
        return existing;
    if (Array.isArray(value)) {
        const copy = new Array(value.length);
        seen.set(value, copy);
        for (let i = 0; i < value.length; i++)
            copy[i] = snapshot_copy_oauthGrantIssuance(value[i], seen);
        Object.freeze(copy);
        snapshot_frozen_oauthGrantIssuance.add(copy);
        return copy;
    }
    const copy = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
    seen.set(value, copy);
    for (const key of Object.keys(value)) {
        const item = snapshot_copy_oauthGrantIssuance(value[key], seen);
        if (key === "__proto__")
            Object.defineProperty(copy, key, { value: item, enumerable: true, configurable: true, writable: true });
        else
            copy[key] = item;
    }
    Object.freeze(copy);
    snapshot_frozen_oauthGrantIssuance.add(copy);
    return copy;
}
/** @throws {never} */
export function snapshot_in_oauthGrantIssuance(value) {
    if (value === null || typeof value !== "object" || snapshot_frozen_oauthGrantIssuance.has(value))
        return value;
    if (!Array.isArray(value)) {
        const keys = Object.keys(value);
        let flat = true;
        for (const key of keys) {
            const item = value[key];
            if (item !== null && typeof item === "object" && !snapshot_frozen_oauthGrantIssuance.has(item)) {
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
            snapshot_frozen_oauthGrantIssuance.add(copy);
            return copy;
        }
    }
    return snapshot_copy_oauthGrantIssuance(value, new WeakMap());
}
/** @throws {never} */
export function snapshot_cache_set_oauthGrantIssuance(cache, key, raw, state) {
    cache.delete(key);
    cache.set(key, { raw, state });
    if (cache.size > 128) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined)
            cache.delete(oldest);
    }
}
/** @throws {never} */
export function adapter_prove_oauthGrantIssuance(state, event) { return adapter_runtime.prove("oauthGrantIssuance", state, event); }
/** @throws {never} */
export function adapter_stringify_oauthGrantIssuance(value) { return JSON.stringify(value); }
