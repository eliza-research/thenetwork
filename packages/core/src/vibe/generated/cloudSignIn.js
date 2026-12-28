// Generated from spec/cloudSignIn.md via Vibestack and VibeLang. Run pnpm run spec:sync.
// GENERATED from spec/cloudSignIn.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { sessionDeadline as webSession_sessionDeadline } from "./webSession.js";
export const adapter_rules = { "source": "spec/cloudSignIn.md", "transitions": { "checkHandoff": "Story: Use my Cloud identity to sign in to this app / The callback requires a live handoff for this app", "recordExchange": "Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity", "checkIdentity": "Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity", "checkPhone": "Story: Use my Cloud identity to sign in to this app / The site checks phone eligibility before issuing a session", "recordSession": "Story: Use my Cloud identity to sign in to this app / The site checks phone eligibility before issuing a session" }, "guards": { "checkHandoff": "Story: Use my Cloud identity to sign in to this app / The callback requires a live handoff for this app", "recordExchange": "Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity", "checkIdentity": "Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity", "checkPhone": "Story: Use my Cloud identity to sign in to this app / The site checks phone eligibility before issuing a session", "recordSession": "Story: Use my Cloud identity to sign in to this app / The site checks phone eligibility before issuing a session" }, "schemas": { "SignInPhase": "Story: Use my Cloud identity to sign in to this app / The callback requires a live handoff for this app", "SignIn": "Story: Use my Cloud identity to sign in to this app / The callback requires a live handoff for this app", "HandoffFacts": "Story: Use my Cloud identity to sign in to this app / The callback requires a live handoff for this app", "CallbackPage": "Story: Use my Cloud identity to sign in to this app / A failed callback returns to the phone page or the home-help page with an error code", "FailedCallbackReturnsToPageCallbackPage": "Story: Use my Cloud identity to sign in to this app / A failed callback returns to the phone page or the home-help page with an error code" } };
/** Story: Use my Cloud identity to sign in to this app / The callback requires a live handoff for this app (spec/cloudSignIn.md) */
export const initial = { phase: "AwaitingHandoff", handoffAccepted: false, exchangeAccepted: false, identityAccepted: false, phoneAllowed: false };
/** Story: Use my Cloud identity to sign in to this app / The callback requires a live handoff for this app (spec/cloudSignIn.md) */
export const validHandoff = { bindingValid: true, pendingLive: true, codeWellFormed: true };
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) */
export const cloudClockSkewMs = exact_cloudSignIn(30 * 1000);
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) */
export const cloudProofLifeMs = exact_cloudSignIn(exact_cloudSignIn(60 * 60) * 1000);
/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current) {
    return alwaysSessionRequiresAcceptedHandoff(current);
}
/** Story: Use my Cloud identity to sign in to this app / The callback requires a live handoff for this app (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function liveBeforeDeadline(asOf, expiresAt) {
    return asOf < expiresAt;
}
/** Story: Use my Cloud identity to sign in to this app / The callback requires a live handoff for this app (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function canCheckHandoff(signIn) {
    return signIn.phase === "AwaitingHandoff";
}
/** Story: Use my Cloud identity to sign in to this app / The callback requires a live handoff for this app (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function checkHandoff(signIn, handoffFacts) {
    //@ ensures (inv(signIn) && canCheckHandoff(signIn)) ==> alwaysSessionRequiresAcceptedHandoff(\result)
    const local_0 = handoffFacts.bindingValid && handoffFacts.pendingLive && handoffFacts.codeWellFormed;
    return { ...signIn, handoffAccepted: local_0, phase: local_0 ? "AwaitingExchange" : "RejectCallback" };
}
/** Story: Use my Cloud identity to sign in to this app / The callback requires a live handoff for this app (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function lawAnExpiredHandoffIsNeverLive(expiresAt) {
    //@ ensures \result === true
    return !liveBeforeDeadline(expiresAt, expiresAt);
}
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function cloudIssuedAtWithinSkew(issuedAtMs, asOf) {
    return issuedAtMs > 0 && issuedAtMs <= exact_cloudSignIn(asOf + cloudClockSkewMs);
}
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function cloudProofLifeValid(issuedAtMs, expiresAtMs) {
    return expiresAtMs <= exact_cloudSignIn(issuedAtMs + cloudProofLifeMs);
}
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function cloudIdentityTimesValid(issuedAtMs, expiresAtMs, asOf) {
    return cloudIssuedAtWithinSkew(issuedAtMs, asOf) && liveBeforeDeadline(asOf, expiresAtMs) && cloudProofLifeValid(issuedAtMs, expiresAtMs);
}
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function lawCloudProofLivesAtMostOneHour(issuedAtMs, asOf) {
    //@ ensures \result === true
    return !cloudIdentityTimesValid(issuedAtMs, exact_cloudSignIn(exact_cloudSignIn(issuedAtMs + cloudProofLifeMs) + 1), asOf);
}
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function lawOneHourProofIsAcceptedWhenIssued(issuedAtMs) {
    //@ ensures \result === true
    return !(issuedAtMs > 0) || cloudIdentityTimesValid(issuedAtMs, exact_cloudSignIn(issuedAtMs + cloudProofLifeMs), issuedAtMs);
}
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function lawCloudIdentityNeedsFutureExpiry(issuedAtMs, asOf) {
    //@ ensures \result === true
    return !cloudIdentityTimesValid(issuedAtMs, asOf, asOf);
}
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function lawCloudIdentityNeedsPositiveIssueTime(expiresAtMs, asOf) {
    //@ ensures \result === true
    return !cloudIdentityTimesValid(0, expiresAtMs, asOf);
}
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function cloudSessionStartedAt(issuedAtMs, asOf) {
    return issuedAtMs <= asOf ? issuedAtMs : asOf;
}
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function lawSessionStartIsNeverFuture(issuedAtMs, asOf) {
    //@ ensures \result === true
    return cloudSessionStartedAt(issuedAtMs, asOf) <= asOf;
}
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function canRecordExchange(signIn) {
    return signIn.phase === "AwaitingExchange" && signIn.handoffAccepted;
}
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function recordExchange(signIn, exchangeAccepted) {
    //@ ensures (inv(signIn) && canRecordExchange(signIn)) ==> alwaysSessionRequiresAcceptedHandoff(\result)
    return { ...signIn, exchangeAccepted: exchangeAccepted, phase: exchangeAccepted ? "AwaitingIdentity" : "DenySignIn" };
}
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function canCheckIdentity(signIn) {
    return signIn.phase === "AwaitingIdentity" && signIn.exchangeAccepted && signIn.handoffAccepted;
}
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function checkIdentity(signIn, identityAvailable, identityValid) {
    //@ ensures (inv(signIn) && canCheckIdentity(signIn)) ==> alwaysSessionRequiresAcceptedHandoff(\result)
    const local_1 = identityAvailable && identityValid;
    return { ...signIn, identityAccepted: local_1, phase: !identityAvailable ? "CloudUnavailable" : (local_1 ? "AwaitingPhone" : "DenySignIn") };
}
/** Story: Use my Cloud identity to sign in to this app / The site checks phone eligibility before issuing a session (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function lawStoredSessionEndsByIdentityExpiry(createdAt, startedAt, ttl, maxAge, identityExpiry) {
    //@ ensures \result === true
    return webSession_sessionDeadline(createdAt, startedAt, ttl, maxAge, true, identityExpiry) <= identityExpiry;
}
/** Story: Use my Cloud identity to sign in to this app / The site checks phone eligibility before issuing a session (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function canCheckPhone(signIn) {
    return signIn.phase === "AwaitingPhone" && signIn.identityAccepted && signIn.exchangeAccepted && signIn.handoffAccepted;
}
/** Story: Use my Cloud identity to sign in to this app / The site checks phone eligibility before issuing a session (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function checkPhone(signIn, phoneAllowed) {
    //@ ensures (inv(signIn) && canCheckPhone(signIn)) ==> alwaysSessionRequiresAcceptedHandoff(\result)
    return { ...signIn, phoneAllowed: phoneAllowed, phase: phoneAllowed ? "AwaitingSession" : "DenySignIn" };
}
/** Story: Use my Cloud identity to sign in to this app / The site checks phone eligibility before issuing a session (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function canRecordSession(signIn) {
    return signIn.phase === "AwaitingSession" && signIn.phoneAllowed && signIn.identityAccepted && signIn.exchangeAccepted && signIn.handoffAccepted;
}
/** Story: Use my Cloud identity to sign in to this app / The site checks phone eligibility before issuing a session (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function recordSession(signIn) {
    //@ ensures (inv(signIn) && canRecordSession(signIn)) ==> alwaysSessionRequiresAcceptedHandoff(\result)
    return { ...signIn, phase: "SignedIn" };
}
/** Story: Use my Cloud identity to sign in to this app / A completed callback passed each issuance check (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function alwaysSessionRequiresAcceptedHandoff(signIn) {
    return !(signIn.phase === "AwaitingSession" || signIn.phase === "SignedIn") || (signIn.handoffAccepted && signIn.exchangeAccepted && signIn.identityAccepted && signIn.phoneAllowed);
}
/** Story: Use my Cloud identity to sign in to this app / A completed callback passed each issuance check (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function sometimesSignsIn(signIn) {
    return signIn.phase === "SignedIn";
}
/** Story: Use my Cloud identity to sign in to this app / A completed callback passed each issuance check (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function sometimesRejectsCallback(signIn) {
    return signIn.phase === "RejectCallback";
}
/** Story: Use my Cloud identity to sign in to this app / A completed callback passed each issuance check (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function sometimesDeniesSignIn(signIn) {
    return signIn.phase === "DenySignIn";
}
/** Story: Use my Cloud identity to sign in to this app / A completed callback passed each issuance check (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function sometimesCloudUnavailable(signIn) {
    return signIn.phase === "CloudUnavailable";
}
/** Story: Use my Cloud identity to sign in to this app / A failed callback returns to the phone page or the home-help page with an error code (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function failedCallbackReturnsToPage(page) {
    return page === "PhoneReturn" || page === "HomeHelpReturn";
}
/** Story: Use my Cloud identity to sign in to this app / A failed callback returns to the phone page or the home-help page with an error code (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function callbackFailureCode(failureStatus) {
    return failureStatus === 400 ? "sign_in_expired" : (failureStatus === 403 ? "sign_in_refused" : "sign_in_unavailable");
}
/** Story: Use my Cloud identity to sign in to this app / A failed callback returns to the phone page or the home-help page with an error code (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function lawJoinAndConnectorFailuresStayJson(page) {
    //@ ensures \result === true
    return !(page === "JoinReturn" || page === "ConnectorReturn" || page === "NoReturn") || !failedCallbackReturnsToPage(page);
}
/** Story: Use my Cloud identity to sign in to this app / A failed callback returns to the phone page or the home-help page with an error code (spec/cloudSignIn.md) @throws {never} */
//@ pure
export function lawFailureCodeIsOneOfThree(failureStatus) {
    //@ ensures \result === true
    return ["sign_in_expired", "sign_in_refused", "sign_in_unavailable"].includes(callbackFailureCode(failureStatus));
}
function adapter_field_cloudSignIn(record, key) {
    const property = Object.getOwnPropertyDescriptor(record, key);
    return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}
/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current, event) {
    if (event.type === "checkHandoff")
        return canCheckHandoff(current);
    if (event.type === "recordExchange")
        return canRecordExchange(current);
    if (event.type === "checkIdentity")
        return canCheckIdentity(current);
    if (event.type === "checkPhone")
        return canCheckPhone(current);
    if (event.type === "recordSession")
        return canRecordSession(current);
    return false;
}
/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current, event) {
    //@ requires inv(current)
    //@ ensures inv(\result)
    if (event.type === "checkHandoff")
        return canCheckHandoff(current) ? checkHandoff(current, event.handoffFacts) : current;
    if (event.type === "recordExchange")
        return canRecordExchange(current) ? recordExchange(current, event.exchangeAccepted) : current;
    if (event.type === "checkIdentity")
        return canCheckIdentity(current) ? checkIdentity(current, event.identityAvailable, event.identityValid) : current;
    if (event.type === "checkPhone")
        return canCheckPhone(current) ? checkPhone(current, event.phoneAllowed) : current;
    if (event.type === "recordSession")
        return canRecordSession(current) ? recordSession(current) : current;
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
        const parse_HandoffFacts = (v) => { if (typeof v !== "object" || v === null || Array.isArray(v))
            return undefined; const o0 = v; const f0_r0 = Object.hasOwn(o0, "bindingValid") ? o0["bindingValid"] : undefined; const f0_v0 = typeof f0_r0 === "boolean" ? f0_r0 : undefined; if (f0_v0 === undefined)
            return undefined; const f0_r1 = Object.hasOwn(o0, "pendingLive") ? o0["pendingLive"] : undefined; const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined)
            return undefined; const f0_r2 = Object.hasOwn(o0, "codeWellFormed") ? o0["codeWellFormed"] : undefined; const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined)
            return undefined; return { bindingValid: f0_v0, pendingLive: f0_v1, codeWellFormed: f0_v2 }; };
        if (type === "checkHandoff") {
            const r0 = Object.hasOwn(raw, "handoffFacts") ? raw["handoffFacts"] : undefined;
            const p0 = parse_HandoffFacts(r0);
            if (p0 === undefined)
                return undefined;
            return { type: "checkHandoff", handoffFacts: p0 };
        }
        if (type === "recordExchange") {
            const r0 = Object.hasOwn(raw, "exchangeAccepted") ? raw["exchangeAccepted"] : undefined;
            const p0 = typeof r0 === "boolean" ? r0 : undefined;
            if (p0 === undefined)
                return undefined;
            return { type: "recordExchange", exchangeAccepted: p0 };
        }
        if (type === "checkIdentity") {
            const r0 = Object.hasOwn(raw, "identityAvailable") ? raw["identityAvailable"] : undefined;
            const p0 = typeof r0 === "boolean" ? r0 : undefined;
            if (p0 === undefined)
                return undefined;
            const r1 = Object.hasOwn(raw, "identityValid") ? raw["identityValid"] : undefined;
            const p1 = typeof r1 === "boolean" ? r1 : undefined;
            if (p1 === undefined)
                return undefined;
            return { type: "checkIdentity", identityAvailable: p0, identityValid: p1 };
        }
        if (type === "checkPhone") {
            const r0 = Object.hasOwn(raw, "phoneAllowed") ? raw["phoneAllowed"] : undefined;
            const p0 = typeof r0 === "boolean" ? r0 : undefined;
            if (p0 === undefined)
                return undefined;
            return { type: "checkPhone", phoneAllowed: p0 };
        }
        if (type === "recordSession")
            return { type: "recordSession" };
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
        const parse_SignIn = (v) => { if (typeof v !== "object" || v === null || Array.isArray(v))
            return undefined; const o0 = v; if (Reflect.ownKeys(o0).length !== 5)
            return undefined; const f0_r0 = adapter_field_cloudSignIn(o0, "phase"); const f0_v0 = (f0_r0 === "AwaitingHandoff" || f0_r0 === "AwaitingExchange" || f0_r0 === "AwaitingIdentity" || f0_r0 === "AwaitingPhone" || f0_r0 === "AwaitingSession" || f0_r0 === "SignedIn" || f0_r0 === "RejectCallback" || f0_r0 === "DenySignIn" || f0_r0 === "CloudUnavailable") ? f0_r0 : undefined; if (f0_v0 === undefined)
            return undefined; const f0_r1 = adapter_field_cloudSignIn(o0, "handoffAccepted"); const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined)
            return undefined; const f0_r2 = adapter_field_cloudSignIn(o0, "exchangeAccepted"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined)
            return undefined; const f0_r3 = adapter_field_cloudSignIn(o0, "identityAccepted"); const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined)
            return undefined; const f0_r4 = adapter_field_cloudSignIn(o0, "phoneAllowed"); const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined)
            return undefined; return { phase: f0_v0, handoffAccepted: f0_v1, exchangeAccepted: f0_v2, identityAccepted: f0_v3, phoneAllowed: f0_v4 }; };
        const parsed = parse_SignIn(x);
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
export function exact_cloudSignIn(n) {
    if (!Number.isSafeInteger(n))
        throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
    return n === 0 ? 0 : n;
}
