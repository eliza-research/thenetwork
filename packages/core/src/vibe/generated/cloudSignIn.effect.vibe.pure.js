// Generated from spec/cloudSignIn.md via Vibestack and VibeLang. Run pnpm run spec:sync.
import * as M from "./cloudSignIn.js";
import * as adapter_runtime from "./_machine.js";
/** @throws {never} */
export const adapter_rules = M.adapter_rules;
/** Story: Use my Cloud identity to sign in to this app / The callback requires a live handoff for this app (spec/cloudSignIn.md) @throws {never} */
export const initial = M.initial;
/** Story: Use my Cloud identity to sign in to this app / The callback requires a live handoff for this app (spec/cloudSignIn.md) @throws {never} */
export const validHandoff = M.validHandoff;
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} */
export const cloudClockSkewMs = M.cloudClockSkewMs;
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} */
export const cloudProofLifeMs = M.cloudProofLifeMs;
/** Every `always` rule at once. Holds initially and after every transition. @throws {never} @throws {never} */
export function inv(current) { return M.inv(current); }
/** Story: Use my Cloud identity to sign in to this app / The callback requires a live handoff for this app (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function liveBeforeDeadline(asOf, expiresAt) { return M.liveBeforeDeadline(asOf, expiresAt); }
/** Story: Use my Cloud identity to sign in to this app / The callback requires a live handoff for this app (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function canCheckHandoff(signIn) { return M.canCheckHandoff(signIn); }
/** Story: Use my Cloud identity to sign in to this app / The callback requires a live handoff for this app (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function checkHandoff(signIn, handoffFacts) { return M.checkHandoff(signIn, handoffFacts); }
/** Story: Use my Cloud identity to sign in to this app / The callback requires a live handoff for this app (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function lawAnExpiredHandoffIsNeverLive(expiresAt) { return M.lawAnExpiredHandoffIsNeverLive(expiresAt); }
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function cloudIssuedAtWithinSkew(issuedAtMs, asOf) { return M.cloudIssuedAtWithinSkew(issuedAtMs, asOf); }
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function cloudProofLifeValid(issuedAtMs, expiresAtMs) { return M.cloudProofLifeValid(issuedAtMs, expiresAtMs); }
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function cloudIdentityTimesValid(issuedAtMs, expiresAtMs, asOf) { return M.cloudIdentityTimesValid(issuedAtMs, expiresAtMs, asOf); }
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function lawCloudProofLivesAtMostOneHour(issuedAtMs, asOf) { return M.lawCloudProofLivesAtMostOneHour(issuedAtMs, asOf); }
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function lawOneHourProofIsAcceptedWhenIssued(issuedAtMs) { return M.lawOneHourProofIsAcceptedWhenIssued(issuedAtMs); }
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function lawCloudIdentityNeedsFutureExpiry(issuedAtMs, asOf) { return M.lawCloudIdentityNeedsFutureExpiry(issuedAtMs, asOf); }
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function lawCloudIdentityNeedsPositiveIssueTime(expiresAtMs, asOf) { return M.lawCloudIdentityNeedsPositiveIssueTime(expiresAtMs, asOf); }
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function cloudSessionStartedAt(issuedAtMs, asOf) { return M.cloudSessionStartedAt(issuedAtMs, asOf); }
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function lawSessionStartIsNeverFuture(issuedAtMs, asOf) { return M.lawSessionStartIsNeverFuture(issuedAtMs, asOf); }
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function canRecordExchange(signIn) { return M.canRecordExchange(signIn); }
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function recordExchange(signIn, exchangeAccepted) { return M.recordExchange(signIn, exchangeAccepted); }
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function canCheckIdentity(signIn) { return M.canCheckIdentity(signIn); }
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function checkIdentity(signIn, identityAvailable, identityValid) { return M.checkIdentity(signIn, identityAvailable, identityValid); }
/** Story: Use my Cloud identity to sign in to this app / The site checks phone eligibility before issuing a session (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function lawStoredSessionEndsByIdentityExpiry(createdAt, startedAt, ttl, maxAge, identityExpiry) { return M.lawStoredSessionEndsByIdentityExpiry(createdAt, startedAt, ttl, maxAge, identityExpiry); }
/** Story: Use my Cloud identity to sign in to this app / The site checks phone eligibility before issuing a session (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function canCheckPhone(signIn) { return M.canCheckPhone(signIn); }
/** Story: Use my Cloud identity to sign in to this app / The site checks phone eligibility before issuing a session (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function checkPhone(signIn, phoneAllowed) { return M.checkPhone(signIn, phoneAllowed); }
/** Story: Use my Cloud identity to sign in to this app / The site checks phone eligibility before issuing a session (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function canRecordSession(signIn) { return M.canRecordSession(signIn); }
/** Story: Use my Cloud identity to sign in to this app / The site checks phone eligibility before issuing a session (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function recordSession(signIn) { return M.recordSession(signIn); }
/** Story: Use my Cloud identity to sign in to this app / A completed callback passed each issuance check (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function alwaysSessionRequiresAcceptedHandoff(signIn) { return M.alwaysSessionRequiresAcceptedHandoff(signIn); }
/** Story: Use my Cloud identity to sign in to this app / A completed callback passed each issuance check (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function sometimesSignsIn(signIn) { return M.sometimesSignsIn(signIn); }
/** Story: Use my Cloud identity to sign in to this app / A completed callback passed each issuance check (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function sometimesRejectsCallback(signIn) { return M.sometimesRejectsCallback(signIn); }
/** Story: Use my Cloud identity to sign in to this app / A completed callback passed each issuance check (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function sometimesDeniesSignIn(signIn) { return M.sometimesDeniesSignIn(signIn); }
/** Story: Use my Cloud identity to sign in to this app / A completed callback passed each issuance check (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function sometimesCloudUnavailable(signIn) { return M.sometimesCloudUnavailable(signIn); }
/** Story: Use my Cloud identity to sign in to this app / A failed callback returns to the phone page or the home-help page with an error code (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function failedCallbackReturnsToPage(page) { return M.failedCallbackReturnsToPage(page); }
/** Story: Use my Cloud identity to sign in to this app / A failed callback returns to the phone page or the home-help page with an error code (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function callbackFailureCode(failureStatus) { return M.callbackFailureCode(failureStatus); }
/** Story: Use my Cloud identity to sign in to this app / A failed callback returns to the phone page or the home-help page with an error code (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function lawJoinAndConnectorFailuresStayJson(page) { return M.lawJoinAndConnectorFailuresStayJson(page); }
/** Story: Use my Cloud identity to sign in to this app / A failed callback returns to the phone page or the home-help page with an error code (spec/cloudSignIn.md) @throws {never} @throws {never} */
export function lawFailureCodeIsOneOfThree(failureStatus) { return M.lawFailureCodeIsOneOfThree(failureStatus); }
/** Do the rules allow this event in this state? @throws {never} @throws {never} */
export function enabled(current, event) { return M.enabled(current, event); }
/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} @throws {never} */
export function step(current, event) { return M.step(current, event); }
/** Turn an untrusted value into an event, or undefined if it is not one. Use it wherever events enter the program: the proofs assume whole numbers and plain data, and this is what makes that true. The result is a fresh copy with exactly the fields the event has, so nothing the caller keeps can change it afterwards. @throws {never} @throws {never} */
export function parseEvent(x) { return M.parseEvent(x); }
/** Turn an untrusted value, such as a state loaded from storage, into a state, or undefined if it is not one. It must have exactly the state's shape (no other fields, whole numbers within their declared bounds, sets that hold nothing twice, prototype-free maps) and satisfy every `always` rule. The result is a fresh copy, so nothing the caller keeps can change it afterwards. @throws {never} @throws {never} */
export function parseState(x) { return M.parseState(x); }
const snapshot_frozen_cloudSignIn = new WeakSet();
/** @throws {never} */
export function snapshot_cloudSignIn(value) {
    if (value === null || typeof value !== "object" || snapshot_frozen_cloudSignIn.has(value))
        return value;
    if (!Object.isFrozen(value))
        Object.freeze(value);
    snapshot_frozen_cloudSignIn.add(value);
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++)
            snapshot_cloudSignIn(value[i]);
    }
    else {
        for (const key of Object.keys(value))
            snapshot_cloudSignIn(value[key]);
    }
    return value;
}
function snapshot_copy_cloudSignIn(value, seen) {
    if (value === null || typeof value !== "object" || snapshot_frozen_cloudSignIn.has(value))
        return value;
    const existing = seen.get(value);
    if (existing !== undefined)
        return existing;
    if (Array.isArray(value)) {
        const copy = new Array(value.length);
        seen.set(value, copy);
        for (let i = 0; i < value.length; i++)
            copy[i] = snapshot_copy_cloudSignIn(value[i], seen);
        Object.freeze(copy);
        snapshot_frozen_cloudSignIn.add(copy);
        return copy;
    }
    const copy = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
    seen.set(value, copy);
    for (const key of Object.keys(value)) {
        const item = snapshot_copy_cloudSignIn(value[key], seen);
        if (key === "__proto__")
            Object.defineProperty(copy, key, { value: item, enumerable: true, configurable: true, writable: true });
        else
            copy[key] = item;
    }
    Object.freeze(copy);
    snapshot_frozen_cloudSignIn.add(copy);
    return copy;
}
/** @throws {never} */
export function snapshot_in_cloudSignIn(value) {
    if (value === null || typeof value !== "object" || snapshot_frozen_cloudSignIn.has(value))
        return value;
    if (!Array.isArray(value)) {
        const keys = Object.keys(value);
        let flat = true;
        for (const key of keys) {
            const item = value[key];
            if (item !== null && typeof item === "object" && !snapshot_frozen_cloudSignIn.has(item)) {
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
            snapshot_frozen_cloudSignIn.add(copy);
            return copy;
        }
    }
    return snapshot_copy_cloudSignIn(value, new WeakMap());
}
/** @throws {never} */
export function snapshot_cache_set_cloudSignIn(cache, key, raw, state) {
    cache.delete(key);
    cache.set(key, { raw, state });
    if (cache.size > 128) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined)
            cache.delete(oldest);
    }
}
/** @throws {never} */
export function adapter_prove_cloudSignIn(state, event) { return adapter_runtime.prove("cloudSignIn", state, event); }
/** @throws {never} */
export function adapter_stringify_cloudSignIn(value) { return JSON.stringify(value); }
