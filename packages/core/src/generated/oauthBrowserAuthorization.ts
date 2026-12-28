// GENERATED from spec/oauthBrowserAuthorization.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Approve access in the browser after proving my phone / A live authorization request is bound to one browser in one app (spec/oauthBrowserAuthorization.md) */
export type BrowserPhase = "BrowserStarting" | "BrowserExpired" | "CheckingClient" | "BrowserBound" | "ShowingPhone" | "HandingOffToCloud" | "StartingOtp" | "ShowingCode" | "VerifyingOtp" | "RetryingOtp" | "CheckingIdentity" | "ShowingConsent" | "IdentityDenied" | "CheckingConsentOwner" | "CheckingCloudGrant" | "ConsentReady" | "ConsentDeclined" | "OwnerChanged" | "CloudDenied" | "SessionRetry" | "AlreadyVerified";
/** Story: Approve access in the browser after proving my phone / A live authorization request is bound to one browser in one app (spec/oauthBrowserAuthorization.md) */
export interface BrowserFlow { phase: BrowserPhase; explicitlyApproved: boolean }
/** Story: Approve access in the browser after proving my phone / An existing session leads to consent or a new sign-in starts (spec/oauthBrowserAuthorization.md) */
export type EntrySession = "SignedIn" | "SignedOut" | "SessionUnavailable";
/** Story: Approve access in the browser after proving my phone / The stored page determines what a form can do (spec/oauthBrowserAuthorization.md) */
export type StoredPage = "PhonePage" | "CodePage" | "ConsentPage" | "SignupEnrollmentPending" | "EnrolledConsentPage";
/** Story: Approve access in the browser after proving my phone / The stored page determines what a form can do (spec/oauthBrowserAuthorization.md) */
export type BrowserForm = "PhoneForm" | "CodeForm" | "ResendCodeForm" | "ChangePhoneForm" | "ConsentForm" | "CancelForm" | "CloudReturn";
/** Story: Approve access in the browser after proving my phone / Only a successful challenge advances phone verification (spec/oauthBrowserAuthorization.md) */
export type IdentityStatus = "IdentityPermitted" | "IdentityRejected" | "IdentityUnavailable";
/** Story: Approve access in the browser after proving my phone / Explicit approval rechecks the owner and the app's required Cloud authority (spec/oauthBrowserAuthorization.md) */
export type ConsentCheck = "CheckAccepted" | "CheckRejected" | "CheckUnavailable";

/** One variant per transition in the spec. */
export type Event =
  | { type: "bindBrowser"; matchesDigest: boolean }
  | { type: "readBrowserClient"; clientExists: boolean }
  | { type: "chooseEntry"; session: EntrySession; cloudRequired: boolean }
  | { type: "readBrowserForm"; page: StoredPage; hasPhone: boolean; form: BrowserForm; approve: boolean }
  | { type: "recordOtpSend"; sent: boolean }
  | { type: "recordOtpVerification"; verified: boolean }
  | { type: "recordBrowserIdentity"; identity: IdentityStatus }
  | { type: "readConsentOwner"; verdict: ConsentCheck }
  | { type: "readConsentAuthority"; verdict: ConsentCheck };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/oauthBrowserAuthorization.md","transitions":{"bindBrowser":"Story: Approve access in the browser after proving my phone / A live authorization request is bound to one browser in one app","readBrowserClient":"Story: Approve access in the browser after proving my phone / A live authorization request is bound to one browser in one app","chooseEntry":"Story: Approve access in the browser after proving my phone / An existing session leads to consent or a new sign-in starts","readBrowserForm":"Story: Approve access in the browser after proving my phone / The stored page determines what a form can do","recordOtpSend":"Story: Approve access in the browser after proving my phone / Only a successful challenge advances phone verification","recordOtpVerification":"Story: Approve access in the browser after proving my phone / Only a successful challenge advances phone verification","recordBrowserIdentity":"Story: Approve access in the browser after proving my phone / Only a successful challenge advances phone verification","readConsentOwner":"Story: Approve access in the browser after proving my phone / Explicit approval rechecks the owner and the app's required Cloud authority","readConsentAuthority":"Story: Approve access in the browser after proving my phone / Explicit approval rechecks the owner and the app's required Cloud authority"},"guards":{"bindBrowser":"Story: Approve access in the browser after proving my phone / A live authorization request is bound to one browser in one app","readBrowserClient":"Story: Approve access in the browser after proving my phone / A live authorization request is bound to one browser in one app","chooseEntry":"Story: Approve access in the browser after proving my phone / An existing session leads to consent or a new sign-in starts","readBrowserForm":"Story: Approve access in the browser after proving my phone / The stored page determines what a form can do","recordOtpSend":"Story: Approve access in the browser after proving my phone / Only a successful challenge advances phone verification","recordOtpVerification":"Story: Approve access in the browser after proving my phone / Only a successful challenge advances phone verification","recordBrowserIdentity":"Story: Approve access in the browser after proving my phone / Only a successful challenge advances phone verification","readConsentOwner":"Story: Approve access in the browser after proving my phone / Explicit approval rechecks the owner and the app's required Cloud authority","readConsentAuthority":"Story: Approve access in the browser after proving my phone / Explicit approval rechecks the owner and the app's required Cloud authority"},"schemas":{"BrowserPhase":"Story: Approve access in the browser after proving my phone / A live authorization request is bound to one browser in one app","BrowserFlow":"Story: Approve access in the browser after proving my phone / A live authorization request is bound to one browser in one app","EntrySession":"Story: Approve access in the browser after proving my phone / An existing session leads to consent or a new sign-in starts","StoredPage":"Story: Approve access in the browser after proving my phone / The stored page determines what a form can do","BrowserForm":"Story: Approve access in the browser after proving my phone / The stored page determines what a form can do","IdentityStatus":"Story: Approve access in the browser after proving my phone / Only a successful challenge advances phone verification","ConsentCheck":"Story: Approve access in the browser after proving my phone / Explicit approval rechecks the owner and the app's required Cloud authority"}};

/** Story: Approve access in the browser after proving my phone / A live authorization request is bound to one browser in one app (spec/oauthBrowserAuthorization.md) */
export const initial: BrowserFlow = { phase: "BrowserStarting", explicitlyApproved: false };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: BrowserFlow): boolean {
  return alwaysIssuanceNeedsExplicitConsent(current);
}

/** Story: Approve access in the browser after proving my phone / A live authorization request is bound to one browser in one app (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function mayCompareBrowserDigest(sameApp: boolean, liveRequest: boolean, cookiePresent: boolean): boolean {
  return sameApp && liveRequest && cookiePresent;
}

/** Story: Approve access in the browser after proving my phone / A live authorization request is bound to one browser in one app (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function canBindBrowser(flow: BrowserFlow): boolean {
  return flow.phase === "BrowserStarting";
}

/** Story: Approve access in the browser after proving my phone / A live authorization request is bound to one browser in one app (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function bindBrowser(flow: BrowserFlow, matchesDigest: boolean): BrowserFlow {
  //@ ensures (inv(flow) && canBindBrowser(flow)) ==> alwaysIssuanceNeedsExplicitConsent(\result)
  //@ ensures (inv(flow) && canBindBrowser(flow)) ==> stepReadyFollowsAuthority(flow, "bindBrowser", \result)
  return { ...flow, phase: matchesDigest ? "CheckingClient" : "BrowserExpired" };
}

/** Story: Approve access in the browser after proving my phone / A live authorization request is bound to one browser in one app (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function canReadBrowserClient(flow: BrowserFlow): boolean {
  return flow.phase === "CheckingClient";
}

/** Story: Approve access in the browser after proving my phone / A live authorization request is bound to one browser in one app (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function readBrowserClient(flow: BrowserFlow, clientExists: boolean): BrowserFlow {
  //@ ensures (inv(flow) && canReadBrowserClient(flow)) ==> alwaysIssuanceNeedsExplicitConsent(\result)
  //@ ensures (inv(flow) && canReadBrowserClient(flow)) ==> stepReadyFollowsAuthority(flow, "readBrowserClient", \result)
  return { ...flow, phase: clientExists ? "BrowserBound" : "BrowserExpired" };
}

/** Story: Approve access in the browser after proving my phone / An existing session leads to consent or a new sign-in starts (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function canChooseEntry(flow: BrowserFlow): boolean {
  return flow.phase === "BrowserStarting";
}

/** Story: Approve access in the browser after proving my phone / An existing session leads to consent or a new sign-in starts (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function chooseEntry(flow: BrowserFlow, session: EntrySession, cloudRequired: boolean): BrowserFlow {
  //@ ensures (inv(flow) && canChooseEntry(flow)) ==> alwaysIssuanceNeedsExplicitConsent(\result)
  //@ ensures (inv(flow) && canChooseEntry(flow)) ==> stepReadyFollowsAuthority(flow, "chooseEntry", \result)
  return { ...flow, phase: session === "SessionUnavailable" ? "SessionRetry" : (session === "SignedIn" ? "CheckingIdentity" : (cloudRequired ? "HandingOffToCloud" : "ShowingPhone")) };
}

/** Story: Approve access in the browser after proving my phone / The stored page determines what a form can do (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function storedPageOf(stepWord: string): StoredPage {
  return stepWord === "phone" ? "PhonePage" : (stepWord === "code" ? "CodePage" : (stepWord === "consent" ? "ConsentPage" : (stepWord === "enrolled" ? "EnrolledConsentPage" : "SignupEnrollmentPending")));
}

/** Story: Approve access in the browser after proving my phone / The stored page determines what a form can do (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function browserFormOf(form: string): BrowserForm {
  return form === "phone" ? "PhoneForm" : (form === "code" ? "CodeForm" : (form === "resend" ? "ResendCodeForm" : (form === "change_phone" ? "ChangePhoneForm" : (form === "consent" ? "ConsentForm" : "CancelForm"))));
}

/** Story: Approve access in the browser after proving my phone / The stored page determines what a form can do (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function lawOnlyThePhoneStepCanResume(stepWord: string): boolean {
  //@ ensures \result === true
  return (storedPageOf(stepWord) === "PhonePage") === (stepWord === "phone");
}

/** Story: Approve access in the browser after proving my phone / The stored page determines what a form can do (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function lawUnknownStepExpiresEveryForm(stepWord: string): boolean {
  //@ ensures \result === true
  return !(stepWord !== "phone" && stepWord !== "code" && stepWord !== "consent" && stepWord !== "enrolled") || storedPageOf(stepWord) === "SignupEnrollmentPending";
}

/** Story: Approve access in the browser after proving my phone / The stored page determines what a form can do (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function lawPostedRouteIsNeverACloudReturn(form: string): boolean {
  //@ ensures \result === true
  return browserFormOf(form) !== "CloudReturn";
}

/** Story: Approve access in the browser after proving my phone / The stored page determines what a form can do (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function canReadBrowserForm(flow: BrowserFlow): boolean {
  return flow.phase === "BrowserBound";
}

/** Story: Approve access in the browser after proving my phone / The stored page determines what a form can do (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function browserEntryMayResume(flow: BrowserFlow, page: StoredPage, hasPhone: boolean): boolean {
  return flow.phase === "BrowserBound" && page === "PhonePage" && !hasPhone;
}

/** Story: Approve access in the browser after proving my phone / The stored page determines what a form can do (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function readBrowserForm(flow: BrowserFlow, page: StoredPage, hasPhone: boolean, form: BrowserForm, approve: boolean): BrowserFlow {
  //@ ensures (inv(flow) && canReadBrowserForm(flow)) ==> alwaysIssuanceNeedsExplicitConsent(\result)
  //@ ensures (inv(flow) && canReadBrowserForm(flow)) ==> stepReadyFollowsAuthority(flow, "readBrowserForm", \result)
  return page === "SignupEnrollmentPending" ? ({ ...flow, phase: "BrowserExpired" } as BrowserFlow) : (form === "PhoneForm" ? ({ ...flow, phase: page === "ConsentPage" || page === "EnrolledConsentPage" ? "AlreadyVerified" : "StartingOtp" } as BrowserFlow) : (form === "CodeForm" ? ({ ...flow, phase: page === "CodePage" && hasPhone ? "VerifyingOtp" : "BrowserExpired" } as BrowserFlow) : (form === "ResendCodeForm" ? ({ ...flow, phase: page === "CodePage" && hasPhone ? "StartingOtp" : "BrowserExpired" } as BrowserFlow) : (form === "ChangePhoneForm" ? ({ ...flow, phase: page === "CodePage" ? "ShowingPhone" : "BrowserExpired" } as BrowserFlow) : (form === "CloudReturn" ? ({ ...flow, phase: browserEntryMayResume(flow, page, hasPhone) ? "CheckingIdentity" : "BrowserExpired" } as BrowserFlow) : (form === "CancelForm" ? ({ ...flow, phase: "ConsentDeclined" } as BrowserFlow) : ((page !== "ConsentPage" && page !== "EnrolledConsentPage") || !hasPhone ? ({ ...flow, phase: "BrowserExpired" } as BrowserFlow) : (approve ? ({ phase: "CheckingConsentOwner", explicitlyApproved: true } as BrowserFlow) : ({ ...flow, phase: "ConsentDeclined" } as BrowserFlow)))))))));
}

/** Story: Approve access in the browser after proving my phone / The stored page determines what a form can do (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function lawBrowserEntryCannotResumeAProvedPage(flow: BrowserFlow, page: StoredPage, hasPhone: boolean): boolean {
  //@ ensures \result === true
  return !(page !== "PhonePage" || hasPhone) || !browserEntryMayResume(flow, page, hasPhone);
}

/** Story: Approve access in the browser after proving my phone / Only a successful challenge advances phone verification (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function canRecordOtpSend(flow: BrowserFlow): boolean {
  return flow.phase === "StartingOtp";
}

/** Story: Approve access in the browser after proving my phone / Only a successful challenge advances phone verification (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function recordOtpSend(flow: BrowserFlow, sent: boolean): BrowserFlow {
  //@ ensures (inv(flow) && canRecordOtpSend(flow)) ==> alwaysIssuanceNeedsExplicitConsent(\result)
  //@ ensures (inv(flow) && canRecordOtpSend(flow)) ==> stepReadyFollowsAuthority(flow, "recordOtpSend", \result)
  return { ...flow, phase: sent ? "ShowingCode" : "ShowingPhone" };
}

/** Story: Approve access in the browser after proving my phone / Only a successful challenge advances phone verification (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function canRecordOtpVerification(flow: BrowserFlow): boolean {
  return flow.phase === "VerifyingOtp";
}

/** Story: Approve access in the browser after proving my phone / Only a successful challenge advances phone verification (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function recordOtpVerification(flow: BrowserFlow, verified: boolean): BrowserFlow {
  //@ ensures (inv(flow) && canRecordOtpVerification(flow)) ==> alwaysIssuanceNeedsExplicitConsent(\result)
  //@ ensures (inv(flow) && canRecordOtpVerification(flow)) ==> stepReadyFollowsAuthority(flow, "recordOtpVerification", \result)
  return { ...flow, phase: verified ? "CheckingIdentity" : "RetryingOtp" };
}

/** Story: Approve access in the browser after proving my phone / Only a successful challenge advances phone verification (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function canRecordBrowserIdentity(flow: BrowserFlow): boolean {
  return flow.phase === "CheckingIdentity";
}

/** Story: Approve access in the browser after proving my phone / Only a successful challenge advances phone verification (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function recordBrowserIdentity(flow: BrowserFlow, identity: IdentityStatus): BrowserFlow {
  //@ ensures (inv(flow) && canRecordBrowserIdentity(flow)) ==> alwaysIssuanceNeedsExplicitConsent(\result)
  //@ ensures (inv(flow) && canRecordBrowserIdentity(flow)) ==> stepReadyFollowsAuthority(flow, "recordBrowserIdentity", \result)
  return { ...flow, phase: identity === "IdentityPermitted" ? "ShowingConsent" : (identity === "IdentityUnavailable" ? "SessionRetry" : "IdentityDenied") };
}

/** Story: Approve access in the browser after proving my phone / Optional signup stays inside the verified authorization request (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function browserSignupAppAllowed(app: string, surfaceOffered: boolean, canReadMembership: boolean, canWriteProfile: boolean): boolean {
  return (app === "ntwrk" || app === "love" || app === "career" || app === "friendship") && surfaceOffered && canReadMembership && canWriteProfile;
}

/** Story: Approve access in the browser after proving my phone / Optional signup stays inside the verified authorization request (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function browserSignupOpenAllowed(flow: BrowserFlow, page: StoredPage, hasPhone: boolean, sameSession: boolean, appAllowed: boolean): boolean {
  return flow.phase === "BrowserBound" && page === "ConsentPage" && hasPhone && sameSession && appAllowed;
}

/** Story: Approve access in the browser after proving my phone / Optional signup stays inside the verified authorization request (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function browserSignupJoinAllowed(openAllowed: boolean, exactForm: boolean, smsAccepted: boolean, currentConsent: boolean): boolean {
  return openAllowed && exactForm && smsAccepted && currentConsent;
}

/** Story: Approve access in the browser after proving my phone / Optional signup stays inside the verified authorization request (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function browserSignupOwnerBindingAllowed(page: StoredPage, createdMember: boolean, sameApp: boolean, sameOrNewOwner: boolean, currentVerifiedOwner: boolean, eligibleMembership: boolean): boolean {
  return page === "SignupEnrollmentPending" && createdMember && sameApp && sameOrNewOwner && currentVerifiedOwner && eligibleMembership;
}

/** Story: Approve access in the browser after proving my phone / Optional signup stays inside the verified authorization request (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function browserSignupConsentAllowed(page: StoredPage, exactApproval: boolean): boolean {
  return page !== "SignupEnrollmentPending" && (page !== "EnrolledConsentPage" || exactApproval);
}

/** Story: Approve access in the browser after proving my phone / Optional signup stays inside the verified authorization request (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function browserSignupMemberAllowed(memberState: string): boolean {
  return memberState === "active" || memberState === "onboarding";
}

/** Story: Approve access in the browser after proving my phone / Optional signup stays inside the verified authorization request (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function lawBrowserSignupNeedsTextConsent(openAllowed: boolean, exactForm: boolean, smsAccepted: boolean, currentConsent: boolean): boolean {
  //@ ensures \result === true
  return !browserSignupJoinAllowed(openAllowed, exactForm, smsAccepted, currentConsent) || (smsAccepted && currentConsent);
}

/** Story: Approve access in the browser after proving my phone / Optional signup stays inside the verified authorization request (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function lawBrowserSignupNeedsFreshApproval(exactApproval: boolean): boolean {
  //@ ensures \result === true
  return !browserSignupConsentAllowed("EnrolledConsentPage", exactApproval) || exactApproval;
}

/** Story: Approve access in the browser after proving my phone / Explicit approval rechecks the owner and the app's required Cloud authority (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function sessionMatchesConsent(sessionRequired: boolean, samePerson: boolean, samePhone: boolean): boolean {
  return !sessionRequired || (samePerson && samePhone);
}

/** Story: Approve access in the browser after proving my phone / Explicit approval rechecks the owner and the app's required Cloud authority (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function canReadConsentOwner(flow: BrowserFlow): boolean {
  return flow.phase === "CheckingConsentOwner" && flow.explicitlyApproved;
}

/** Story: Approve access in the browser after proving my phone / Explicit approval rechecks the owner and the app's required Cloud authority (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function readConsentOwner(flow: BrowserFlow, verdict: ConsentCheck): BrowserFlow {
  //@ ensures (inv(flow) && canReadConsentOwner(flow)) ==> alwaysIssuanceNeedsExplicitConsent(\result)
  //@ ensures (inv(flow) && canReadConsentOwner(flow)) ==> stepReadyFollowsAuthority(flow, "readConsentOwner", \result)
  return { ...flow, phase: verdict === "CheckAccepted" ? "CheckingCloudGrant" : (verdict === "CheckUnavailable" ? "SessionRetry" : "OwnerChanged") };
}

/** Story: Approve access in the browser after proving my phone / Explicit approval rechecks the owner and the app's required Cloud authority (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function canReadConsentAuthority(flow: BrowserFlow): boolean {
  return flow.phase === "CheckingCloudGrant" && flow.explicitlyApproved;
}

/** Story: Approve access in the browser after proving my phone / Explicit approval rechecks the owner and the app's required Cloud authority (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function readConsentAuthority(flow: BrowserFlow, verdict: ConsentCheck): BrowserFlow {
  //@ ensures (inv(flow) && canReadConsentAuthority(flow)) ==> alwaysIssuanceNeedsExplicitConsent(\result)
  //@ ensures (inv(flow) && canReadConsentAuthority(flow)) ==> stepReadyFollowsAuthority(flow, "readConsentAuthority", \result)
  return { ...flow, phase: verdict === "CheckAccepted" ? "ConsentReady" : (verdict === "CheckUnavailable" ? "SessionRetry" : "CloudDenied") };
}

/** Story: Approve access in the browser after proving my phone / Explicit approval rechecks the owner and the app's required Cloud authority (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function alwaysIssuanceNeedsExplicitConsent(flow: BrowserFlow): boolean {
  return !(flow.phase === "CheckingConsentOwner" || flow.phase === "CheckingCloudGrant" || flow.phase === "ConsentReady") || flow.explicitlyApproved;
}

/** Story: Approve access in the browser after proving my phone / Explicit approval rechecks the owner and the app's required Cloud authority (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function stepReadyFollowsAuthority(before: BrowserFlow, via: string, after: BrowserFlow): boolean {
  return !(after.phase === "ConsentReady") || (before.phase === "CheckingCloudGrant" && via === "readConsentAuthority");
}

/** Story: Approve access in the browser after proving my phone / Explicit approval rechecks the owner and the app's required Cloud authority (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function sometimesReachesConsent(flow: BrowserFlow): boolean {
  return flow.phase === "ShowingConsent";
}

/** Story: Approve access in the browser after proving my phone / Explicit approval rechecks the owner and the app's required Cloud authority (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function sometimesApprovesConsent(flow: BrowserFlow): boolean {
  return flow.phase === "ConsentReady";
}

/** Story: Approve access in the browser after proving my phone / Explicit approval rechecks the owner and the app's required Cloud authority (spec/oauthBrowserAuthorization.md) @throws {never} */
//@ pure
export function sometimesDeclinesConsent(flow: BrowserFlow): boolean {
  return flow.phase === "ConsentDeclined";
}

function adapter_field_oauthBrowserAuthorization(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: BrowserFlow, event: Event): boolean {
  if (event.type === "bindBrowser") return canBindBrowser(current);
  if (event.type === "readBrowserClient") return canReadBrowserClient(current);
  if (event.type === "chooseEntry") return canChooseEntry(current);
  if (event.type === "readBrowserForm") return canReadBrowserForm(current);
  if (event.type === "recordOtpSend") return canRecordOtpSend(current);
  if (event.type === "recordOtpVerification") return canRecordOtpVerification(current);
  if (event.type === "recordBrowserIdentity") return canRecordBrowserIdentity(current);
  if (event.type === "readConsentOwner") return canReadConsentOwner(current);
  if (event.type === "readConsentAuthority") return canReadConsentAuthority(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: BrowserFlow, event: Event): BrowserFlow {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "bindBrowser") return canBindBrowser(current) ? bindBrowser(current, event.matchesDigest) : current;
  if (event.type === "readBrowserClient") return canReadBrowserClient(current) ? readBrowserClient(current, event.clientExists) : current;
  if (event.type === "chooseEntry") return canChooseEntry(current) ? chooseEntry(current, event.session, event.cloudRequired) : current;
  if (event.type === "readBrowserForm") return canReadBrowserForm(current) ? readBrowserForm(current, event.page, event.hasPhone, event.form, event.approve) : current;
  if (event.type === "recordOtpSend") return canRecordOtpSend(current) ? recordOtpSend(current, event.sent) : current;
  if (event.type === "recordOtpVerification") return canRecordOtpVerification(current) ? recordOtpVerification(current, event.verified) : current;
  if (event.type === "recordBrowserIdentity") return canRecordBrowserIdentity(current) ? recordBrowserIdentity(current, event.identity) : current;
  if (event.type === "readConsentOwner") return canReadConsentOwner(current) ? readConsentOwner(current, event.verdict) : current;
  if (event.type === "readConsentAuthority") return canReadConsentAuthority(current) ? readConsentAuthority(current, event.verdict) : current;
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
    if (type === "bindBrowser") { const r0 = Object.hasOwn(raw, "matchesDigest") ? raw["matchesDigest"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "bindBrowser", matchesDigest: p0 }; }
    if (type === "readBrowserClient") { const r0 = Object.hasOwn(raw, "clientExists") ? raw["clientExists"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "readBrowserClient", clientExists: p0 }; }
    if (type === "chooseEntry") { const r0 = Object.hasOwn(raw, "session") ? raw["session"] : undefined; const p0 = (r0 === "SignedIn" || r0 === "SignedOut" || r0 === "SessionUnavailable") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "cloudRequired") ? raw["cloudRequired"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "chooseEntry", session: p0, cloudRequired: p1 }; }
    if (type === "readBrowserForm") { const r0 = Object.hasOwn(raw, "page") ? raw["page"] : undefined; const p0 = (r0 === "PhonePage" || r0 === "CodePage" || r0 === "ConsentPage" || r0 === "SignupEnrollmentPending" || r0 === "EnrolledConsentPage") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "hasPhone") ? raw["hasPhone"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "form") ? raw["form"] : undefined; const p2 = (r2 === "PhoneForm" || r2 === "CodeForm" || r2 === "ResendCodeForm" || r2 === "ChangePhoneForm" || r2 === "ConsentForm" || r2 === "CancelForm" || r2 === "CloudReturn") ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "approve") ? raw["approve"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; return { type: "readBrowserForm", page: p0, hasPhone: p1, form: p2, approve: p3 }; }
    if (type === "recordOtpSend") { const r0 = Object.hasOwn(raw, "sent") ? raw["sent"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "recordOtpSend", sent: p0 }; }
    if (type === "recordOtpVerification") { const r0 = Object.hasOwn(raw, "verified") ? raw["verified"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "recordOtpVerification", verified: p0 }; }
    if (type === "recordBrowserIdentity") { const r0 = Object.hasOwn(raw, "identity") ? raw["identity"] : undefined; const p0 = (r0 === "IdentityPermitted" || r0 === "IdentityRejected" || r0 === "IdentityUnavailable") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "recordBrowserIdentity", identity: p0 }; }
    if (type === "readConsentOwner") { const r0 = Object.hasOwn(raw, "verdict") ? raw["verdict"] : undefined; const p0 = (r0 === "CheckAccepted" || r0 === "CheckRejected" || r0 === "CheckUnavailable") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "readConsentOwner", verdict: p0 }; }
    if (type === "readConsentAuthority") { const r0 = Object.hasOwn(raw, "verdict") ? raw["verdict"] : undefined; const p0 = (r0 === "CheckAccepted" || r0 === "CheckRejected" || r0 === "CheckUnavailable") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "readConsentAuthority", verdict: p0 }; }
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
export function parseState(x: unknown): BrowserFlow | undefined {
  try {
    const parse_BrowserFlow = (v: unknown): BrowserFlow | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 2) return undefined; const f0_r0 = adapter_field_oauthBrowserAuthorization(o0, "phase"); const f0_v0 = (f0_r0 === "BrowserStarting" || f0_r0 === "BrowserExpired" || f0_r0 === "CheckingClient" || f0_r0 === "BrowserBound" || f0_r0 === "ShowingPhone" || f0_r0 === "HandingOffToCloud" || f0_r0 === "StartingOtp" || f0_r0 === "ShowingCode" || f0_r0 === "VerifyingOtp" || f0_r0 === "RetryingOtp" || f0_r0 === "CheckingIdentity" || f0_r0 === "ShowingConsent" || f0_r0 === "IdentityDenied" || f0_r0 === "CheckingConsentOwner" || f0_r0 === "CheckingCloudGrant" || f0_r0 === "ConsentReady" || f0_r0 === "ConsentDeclined" || f0_r0 === "OwnerChanged" || f0_r0 === "CloudDenied" || f0_r0 === "SessionRetry" || f0_r0 === "AlreadyVerified") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_oauthBrowserAuthorization(o0, "explicitlyApproved"); const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; return { phase: f0_v0, explicitlyApproved: f0_v1 }; };
    const parsed: BrowserFlow | undefined = parse_BrowserFlow(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): BrowserFlow {
  //@ ensures inv(\result)
  return initial;
}
