// Generated from spec/cloudSignIn.md via Vibestack and VibeLang. Run pnpm run spec:sync.
import * as adapter_runtime from "./_machine.ts";
import type { SignIn, HandoffFacts, CallbackPage, FailedCallbackReturnsToPageCallbackPage, Event } from "./cloudSignIn.ts";
/** @throws {never} */
export declare const adapter_rules: {
    readonly source: string;
    readonly transitions: Readonly<Record<string, string>>;
    readonly guards: Readonly<Record<string, string>>;
    readonly schemas: Readonly<Record<string, string>>;
};
/** Story: Use my Cloud identity to sign in to this app / The callback requires a live handoff for this app (spec/cloudSignIn.md) @throws {never} */
export declare const initial: SignIn;
/** Story: Use my Cloud identity to sign in to this app / The callback requires a live handoff for this app (spec/cloudSignIn.md) @throws {never} */
export declare const validHandoff: HandoffFacts;
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} */
export declare const cloudClockSkewMs: number;
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} */
export declare const cloudProofLifeMs: number;
/** Every `always` rule at once. Holds initially and after every transition. @throws {never} @throws {never} */
export declare function inv(current: SignIn): boolean;
/** Story: Use my Cloud identity to sign in to this app / The callback requires a live handoff for this app (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function liveBeforeDeadline(asOf: number, expiresAt: number): boolean;
/** Story: Use my Cloud identity to sign in to this app / The callback requires a live handoff for this app (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function canCheckHandoff(signIn: SignIn): boolean;
/** Story: Use my Cloud identity to sign in to this app / The callback requires a live handoff for this app (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function checkHandoff(signIn: SignIn, handoffFacts: HandoffFacts): SignIn;
/** Story: Use my Cloud identity to sign in to this app / The callback requires a live handoff for this app (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function lawAnExpiredHandoffIsNeverLive(expiresAt: number): boolean;
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function cloudIssuedAtWithinSkew(issuedAtMs: number, asOf: number): boolean;
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function cloudProofLifeValid(issuedAtMs: number, expiresAtMs: number): boolean;
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function cloudIdentityTimesValid(issuedAtMs: number, expiresAtMs: number, asOf: number): boolean;
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function lawCloudProofLivesAtMostOneHour(issuedAtMs: number, asOf: number): boolean;
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function lawOneHourProofIsAcceptedWhenIssued(issuedAtMs: number): boolean;
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function lawCloudIdentityNeedsFutureExpiry(issuedAtMs: number, asOf: number): boolean;
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function lawCloudIdentityNeedsPositiveIssueTime(expiresAtMs: number, asOf: number): boolean;
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function cloudSessionStartedAt(issuedAtMs: number, asOf: number): number;
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function lawSessionStartIsNeverFuture(issuedAtMs: number, asOf: number): boolean;
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function canRecordExchange(signIn: SignIn): boolean;
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function recordExchange(signIn: SignIn, exchangeAccepted: boolean): SignIn;
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function canCheckIdentity(signIn: SignIn): boolean;
/** Story: Use my Cloud identity to sign in to this app / Cloud must accept the exchange and return a live identity (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function checkIdentity(signIn: SignIn, identityAvailable: boolean, identityValid: boolean): SignIn;
/** Story: Use my Cloud identity to sign in to this app / The site checks phone eligibility before issuing a session (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function lawStoredSessionEndsByIdentityExpiry(createdAt: number, startedAt: number, ttl: number, maxAge: number, identityExpiry: number): boolean;
/** Story: Use my Cloud identity to sign in to this app / The site checks phone eligibility before issuing a session (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function canCheckPhone(signIn: SignIn): boolean;
/** Story: Use my Cloud identity to sign in to this app / The site checks phone eligibility before issuing a session (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function checkPhone(signIn: SignIn, phoneAllowed: boolean): SignIn;
/** Story: Use my Cloud identity to sign in to this app / The site checks phone eligibility before issuing a session (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function canRecordSession(signIn: SignIn): boolean;
/** Story: Use my Cloud identity to sign in to this app / The site checks phone eligibility before issuing a session (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function recordSession(signIn: SignIn): SignIn;
/** Story: Use my Cloud identity to sign in to this app / A completed callback passed each issuance check (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function alwaysSessionRequiresAcceptedHandoff(signIn: SignIn): boolean;
/** Story: Use my Cloud identity to sign in to this app / A completed callback passed each issuance check (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function sometimesSignsIn(signIn: SignIn): boolean;
/** Story: Use my Cloud identity to sign in to this app / A completed callback passed each issuance check (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function sometimesRejectsCallback(signIn: SignIn): boolean;
/** Story: Use my Cloud identity to sign in to this app / A completed callback passed each issuance check (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function sometimesDeniesSignIn(signIn: SignIn): boolean;
/** Story: Use my Cloud identity to sign in to this app / A completed callback passed each issuance check (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function sometimesCloudUnavailable(signIn: SignIn): boolean;
/** Story: Use my Cloud identity to sign in to this app / A failed callback returns to the phone page or the home-help page with an error code (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function failedCallbackReturnsToPage(page: CallbackPage): page is FailedCallbackReturnsToPageCallbackPage;
/** Story: Use my Cloud identity to sign in to this app / A failed callback returns to the phone page or the home-help page with an error code (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function callbackFailureCode(failureStatus: number): string;
/** Story: Use my Cloud identity to sign in to this app / A failed callback returns to the phone page or the home-help page with an error code (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function lawJoinAndConnectorFailuresStayJson(page: CallbackPage): boolean;
/** Story: Use my Cloud identity to sign in to this app / A failed callback returns to the phone page or the home-help page with an error code (spec/cloudSignIn.md) @throws {never} @throws {never} */
export declare function lawFailureCodeIsOneOfThree(failureStatus: number): boolean;
/** Do the rules allow this event in this state? @throws {never} @throws {never} */
export declare function enabled(current: SignIn, event: Event): boolean;
/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} @throws {never} */
export declare function step(current: SignIn, event: Event): SignIn;
/** Turn an untrusted value into an event, or undefined if it is not one. Use it wherever events enter the program: the proofs assume whole numbers and plain data, and this is what makes that true. The result is a fresh copy with exactly the fields the event has, so nothing the caller keeps can change it afterwards. @throws {never} @throws {never} */
export declare function parseEvent(x: unknown): Event | undefined;
/** Turn an untrusted value, such as a state loaded from storage, into a state, or undefined if it is not one. It must have exactly the state's shape (no other fields, whole numbers within their declared bounds, sets that hold nothing twice, prototype-free maps) and satisfy every `always` rule. The result is a fresh copy, so nothing the caller keeps can change it afterwards. @throws {never} @throws {never} */
export declare function parseState(x: unknown): SignIn | undefined;
/** @throws {never} */
export declare function snapshot_cloudSignIn<A>(value: A): A;
/** @throws {never} */
export declare function snapshot_in_cloudSignIn<A>(value: A): A;
/** @throws {never} */
export declare function snapshot_cache_set_cloudSignIn<S>(cache: Map<string, {
    readonly raw: string;
    readonly state: S;
}>, key: string, raw: string, state: S): void;
/** @throws {never} */
export declare function adapter_prove_cloudSignIn<A, B extends {
    readonly type: string;
}>(state: A, event: B): adapter_runtime.Proven<A, "cloudSignIn", B>;
/** @throws {never} */
export declare function adapter_stringify_cloudSignIn(value: unknown): string;
