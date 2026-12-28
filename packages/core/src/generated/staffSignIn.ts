// GENERATED from spec/staffSignIn.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Sign in as myself / The console takes a token out of the address before it calls the server (spec/staffSignIn.md) */
export type SignInPhase = "Opening" | "Checking" | "AskingToken" | "AskingAccess" | "SignedIn" | "NoStaffRole" | "NeedsSecondFactor" | "SiteRefused" | "CheckFailed";
/** Story: Sign in as myself / The console takes a token out of the address before it calls the server (spec/staffSignIn.md) */
export type SignInMethod = "NoCredential" | "TokenCredential" | "AccessCredential";
/** Story: Sign in as myself / The console takes a token out of the address before it calls the server (spec/staffSignIn.md) */
export interface StaffSignIn { phase: SignInPhase; method: SignInMethod; tokenInAddress: boolean; secondFactor: boolean; roleCount: number }
/** Story: Sign in as myself / The server answer decides the sign-in phase (spec/staffSignIn.md) */
export type IdentityAnswer = "IdentityAccepted" | "SignInNeeded" | "IdentityWithoutRole" | "SiteNotAllowed" | "ServerUnreachable";
/** Story: Keep my session bound to my roles / Each sign-in phase has one view (spec/staffSignIn.md) */
export type SignInView = "ShowLoading" | "ShowTokenForm" | "ShowAccessLink" | "ShowConsole" | "ShowNoRole" | "ShowSecondFactorNeeded" | "ShowSiteRefused" | "ShowRetry";
/** Story: Start a console that holds real data only behind single sign-on / Real data outside a local development setup needs Cloudflare Access (spec/staffSignIn.md) */
export type PlatformEnv = "EnvUnset" | "EnvUnknown" | "EnvDev" | "EnvStaging" | "EnvProduction";

/** One variant per transition in the spec. */
export type Event =
  | { type: "openConsole"; tokenFound: boolean }
  | { type: "answerIdentity"; answer: IdentityAnswer; viaAccess: boolean; secondFactorShown: boolean; grants: number }
  | { type: "submitToken"; tokenChars: number }
  | { type: "signInAgain" }
  | { type: "retryCheck" }
  | { type: "endSession"; roleRemoved: boolean };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/staffSignIn.md","transitions":{"openConsole":"Story: Sign in as myself / The console takes a token out of the address before it calls the server","answerIdentity":"Story: Sign in as myself / The server answer decides the sign-in phase","submitToken":"Story: Sign in as myself / The token form accepts a pasted token and checks it again","signInAgain":"Story: Sign in as myself / A single sign-on viewer signs in again through Cloudflare Access","retryCheck":"Story: Sign in as myself / A failed check can be tried again","endSession":"Story: Keep my session bound to my roles / An expired sign-in or a changed role ends the signed-in phase"},"guards":{"openConsole":"Story: Sign in as myself / The console takes a token out of the address before it calls the server","answerIdentity":"Story: Sign in as myself / The server answer decides the sign-in phase","submitToken":"Story: Sign in as myself / The token form accepts a pasted token and checks it again","signInAgain":"Story: Sign in as myself / A single sign-on viewer signs in again through Cloudflare Access","retryCheck":"Story: Sign in as myself / A failed check can be tried again","endSession":"Story: Keep my session bound to my roles / An expired sign-in or a changed role ends the signed-in phase"},"schemas":{"SignInPhase":"Story: Sign in as myself / The console takes a token out of the address before it calls the server","SignInMethod":"Story: Sign in as myself / The console takes a token out of the address before it calls the server","StaffSignIn":"Story: Sign in as myself / The console takes a token out of the address before it calls the server","IdentityAnswer":"Story: Sign in as myself / The server answer decides the sign-in phase","SignInView":"Story: Keep my session bound to my roles / Each sign-in phase has one view","PlatformEnv":"Story: Start a console that holds real data only behind single sign-on / Real data outside a local development setup needs Cloudflare Access"}};

/** Story: Sign in as myself / The console takes a token out of the address before it calls the server (spec/staffSignIn.md) */
export const initial: StaffSignIn = { phase: "Opening", method: "NoCredential", tokenInAddress: true, secondFactor: false, roleCount: 0 };
/** Story: Sign in as myself / A second factor is the multi-factor method or two distinct methods (spec/staffSignIn.md) */
export const staffSignInDistinctMethodsForSecondFactor: number = 2;

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: StaffSignIn): boolean {
  return alwaysAddressHoldsNoTokenAfterOpening(current) && alwaysSignedInHoldsARole(current) && alwaysSignedInNamesItsMethod(current) && alwaysAccessSessionHasASecondFactor(current) && alwaysTokenFormOnlyForTokenServers(current) && alwaysAccessLinkOnlyForAccessServers(current);
}

/** Story: Sign in as myself / The console takes a token out of the address before it calls the server (spec/staffSignIn.md) @throws {never} */
//@ pure
export function canOpenConsole(signIn: StaffSignIn): boolean {
  return signIn.phase === "Opening";
}

/** Story: Sign in as myself / The console takes a token out of the address before it calls the server (spec/staffSignIn.md) @throws {never} */
//@ pure
export function openConsole(signIn: StaffSignIn, tokenFound: boolean): StaffSignIn {
  //@ ensures (inv(signIn) && canOpenConsole(signIn)) ==> alwaysAddressHoldsNoTokenAfterOpening(\result)
  //@ ensures (inv(signIn) && canOpenConsole(signIn)) ==> alwaysSignedInHoldsARole(\result)
  //@ ensures (inv(signIn) && canOpenConsole(signIn)) ==> alwaysSignedInNamesItsMethod(\result)
  //@ ensures (inv(signIn) && canOpenConsole(signIn)) ==> alwaysAccessSessionHasASecondFactor(\result)
  //@ ensures (inv(signIn) && canOpenConsole(signIn)) ==> alwaysTokenFormOnlyForTokenServers(\result)
  //@ ensures (inv(signIn) && canOpenConsole(signIn)) ==> alwaysAccessLinkOnlyForAccessServers(\result)
  //@ ensures (inv(signIn) && canOpenConsole(signIn)) ==> stepSignInFollowsAnAcceptedAnswer(signIn, "openConsole", \result)
  //@ ensures (inv(signIn) && canOpenConsole(signIn)) ==> stepEndedSessionHoldsNoRoles(signIn, "openConsole", \result)
  return { ...signIn, phase: "Checking", tokenInAddress: false, secondFactor: false, roleCount: 0, method: tokenFound ? "TokenCredential" : signIn.method };
}

/** Story: Sign in as myself / The console takes a token out of the address before it calls the server (spec/staffSignIn.md) @throws {never} */
//@ pure
export function alwaysAddressHoldsNoTokenAfterOpening(signIn: StaffSignIn): boolean {
  return !(signIn.phase !== "Opening") || !signIn.tokenInAddress;
}

/** Story: Sign in as myself / The server answer decides the sign-in phase (spec/staffSignIn.md) @throws {never} */
//@ pure
export function phaseForAnswer(answer: IdentityAnswer, viaAccess: boolean, secondFactorShown: boolean, grants: number): SignInPhase {
  return answer === "IdentityAccepted" ? (grants <= 0 ? "NoStaffRole" : (viaAccess && !secondFactorShown ? "NeedsSecondFactor" : "SignedIn")) : (answer === "SignInNeeded" ? (viaAccess ? "AskingAccess" : "AskingToken") : (answer === "IdentityWithoutRole" ? "NoStaffRole" : (answer === "SiteNotAllowed" ? "SiteRefused" : "CheckFailed")));
}

/** Story: Sign in as myself / The server answer decides the sign-in phase (spec/staffSignIn.md) @throws {never} */
//@ pure
export function methodForAnswer(answer: IdentityAnswer, viaAccess: boolean, method: SignInMethod): SignInMethod {
  return answer === "IdentityAccepted" || answer === "SignInNeeded" || answer === "IdentityWithoutRole" ? (viaAccess ? "AccessCredential" : "TokenCredential") : method;
}

/** Story: Sign in as myself / The server answer decides the sign-in phase (spec/staffSignIn.md) @throws {never} */
//@ pure
export function canAnswerIdentity(signIn: StaffSignIn, grants: number): boolean {
  return signIn.phase === "Checking" && grants >= 0;
}

/** Story: Sign in as myself / The server answer decides the sign-in phase (spec/staffSignIn.md) @throws {never} */
//@ pure
export function answerIdentity(signIn: StaffSignIn, answer: IdentityAnswer, viaAccess: boolean, secondFactorShown: boolean, grants: number): StaffSignIn {
  //@ ensures (inv(signIn) && canAnswerIdentity(signIn, grants)) ==> alwaysAddressHoldsNoTokenAfterOpening(\result)
  //@ ensures (inv(signIn) && canAnswerIdentity(signIn, grants)) ==> alwaysSignedInHoldsARole(\result)
  //@ ensures (inv(signIn) && canAnswerIdentity(signIn, grants)) ==> alwaysSignedInNamesItsMethod(\result)
  //@ ensures (inv(signIn) && canAnswerIdentity(signIn, grants)) ==> alwaysAccessSessionHasASecondFactor(\result)
  //@ ensures (inv(signIn) && canAnswerIdentity(signIn, grants)) ==> alwaysTokenFormOnlyForTokenServers(\result)
  //@ ensures (inv(signIn) && canAnswerIdentity(signIn, grants)) ==> alwaysAccessLinkOnlyForAccessServers(\result)
  //@ ensures (inv(signIn) && canAnswerIdentity(signIn, grants)) ==> stepSignInFollowsAnAcceptedAnswer(signIn, "answerIdentity", \result)
  //@ ensures (inv(signIn) && canAnswerIdentity(signIn, grants)) ==> stepEndedSessionHoldsNoRoles(signIn, "answerIdentity", \result)
  const local_0 = answer === "IdentityAccepted";
  return { ...signIn, phase: phaseForAnswer(answer, viaAccess, secondFactorShown, grants), method: methodForAnswer(answer, viaAccess, signIn.method), secondFactor: local_0 && viaAccess && secondFactorShown, roleCount: local_0 ? grants : 0 };
}

/** Story: Sign in as myself / The server answer decides the sign-in phase (spec/staffSignIn.md) @throws {never} */
//@ pure
export function lawAccessServerNeverAsksForAToken(answer: IdentityAnswer, secondFactorShown: boolean, grants: number): boolean {
  //@ ensures \result === true
  return phaseForAnswer(answer, true, secondFactorShown, grants) !== "AskingToken";
}

/** Story: Sign in as myself / The server answer decides the sign-in phase (spec/staffSignIn.md) @throws {never} */
//@ pure
export function lawAccessNeedsTheSecondFactor(grants: number): boolean {
  //@ ensures \result === true
  return phaseForAnswer("IdentityAccepted", true, false, grants) !== "SignedIn";
}

/** Story: Sign in as myself / The server answer decides the sign-in phase (spec/staffSignIn.md) @throws {never} */
//@ pure
export function alwaysSignedInHoldsARole(signIn: StaffSignIn): boolean {
  return !(signIn.phase === "SignedIn") || signIn.roleCount > 0;
}

/** Story: Sign in as myself / The server answer decides the sign-in phase (spec/staffSignIn.md) @throws {never} */
//@ pure
export function alwaysSignedInNamesItsMethod(signIn: StaffSignIn): boolean {
  return !(signIn.phase === "SignedIn" || signIn.phase === "NoStaffRole" || signIn.phase === "NeedsSecondFactor") || signIn.method !== "NoCredential";
}

/** Story: Sign in as myself / The server answer decides the sign-in phase (spec/staffSignIn.md) @throws {never} */
//@ pure
export function alwaysAccessSessionHasASecondFactor(signIn: StaffSignIn): boolean {
  return !(signIn.phase === "SignedIn" && signIn.method === "AccessCredential") || signIn.secondFactor;
}

/** Story: Sign in as myself / The server answer decides the sign-in phase (spec/staffSignIn.md) @throws {never} */
//@ pure
export function alwaysTokenFormOnlyForTokenServers(signIn: StaffSignIn): boolean {
  return !(signIn.phase === "AskingToken") || signIn.method === "TokenCredential";
}

/** Story: Sign in as myself / The server answer decides the sign-in phase (spec/staffSignIn.md) @throws {never} */
//@ pure
export function alwaysAccessLinkOnlyForAccessServers(signIn: StaffSignIn): boolean {
  return !(signIn.phase === "AskingAccess" || signIn.phase === "NeedsSecondFactor") || signIn.method === "AccessCredential";
}

/** Story: Sign in as myself / The server answer decides the sign-in phase (spec/staffSignIn.md) @throws {never} */
//@ pure
export function stepSignInFollowsAnAcceptedAnswer(before: StaffSignIn, via: string, after: StaffSignIn): boolean {
  return !(after.phase === "SignedIn" && before.phase !== "SignedIn") || (via === "answerIdentity" && before.phase === "Checking");
}

/** Story: Sign in as myself / The server answer decides the sign-in phase (spec/staffSignIn.md) @throws {never} */
//@ pure
export function sometimesSignedInWithAToken(signIn: StaffSignIn): boolean {
  return signIn.phase === "SignedIn" && signIn.method === "TokenCredential";
}

/** Story: Sign in as myself / The server answer decides the sign-in phase (spec/staffSignIn.md) @throws {never} */
//@ pure
export function sometimesSignedInWithAccess(signIn: StaffSignIn): boolean {
  return signIn.phase === "SignedIn" && signIn.method === "AccessCredential";
}

/** Story: Sign in as myself / The server answer decides the sign-in phase (spec/staffSignIn.md) @throws {never} */
//@ pure
export function sometimesNoStaffRole(signIn: StaffSignIn): boolean {
  return signIn.phase === "NoStaffRole";
}

/** Story: Sign in as myself / The server answer decides the sign-in phase (spec/staffSignIn.md) @throws {never} */
//@ pure
export function sometimesNeedsSecondFactor(signIn: StaffSignIn): boolean {
  return signIn.phase === "NeedsSecondFactor";
}

/** Story: Sign in as myself / The server answer decides the sign-in phase (spec/staffSignIn.md) @throws {never} */
//@ pure
export function sometimesSiteRefused(signIn: StaffSignIn): boolean {
  return signIn.phase === "SiteRefused";
}

/** Story: Sign in as myself / The token form accepts a pasted token and checks it again (spec/staffSignIn.md) @throws {never} */
//@ pure
export function canSubmitToken(signIn: StaffSignIn, tokenChars: number): boolean {
  return tokenChars > 0 && (signIn.phase === "AskingToken" || (signIn.phase === "NoStaffRole" && signIn.method === "TokenCredential"));
}

/** Story: Sign in as myself / The token form accepts a pasted token and checks it again (spec/staffSignIn.md) @throws {never} */
//@ pure
export function submitToken(signIn: StaffSignIn, tokenChars: number): StaffSignIn {
  //@ ensures (inv(signIn) && canSubmitToken(signIn, tokenChars)) ==> alwaysAddressHoldsNoTokenAfterOpening(\result)
  //@ ensures (inv(signIn) && canSubmitToken(signIn, tokenChars)) ==> alwaysSignedInHoldsARole(\result)
  //@ ensures (inv(signIn) && canSubmitToken(signIn, tokenChars)) ==> alwaysSignedInNamesItsMethod(\result)
  //@ ensures (inv(signIn) && canSubmitToken(signIn, tokenChars)) ==> alwaysAccessSessionHasASecondFactor(\result)
  //@ ensures (inv(signIn) && canSubmitToken(signIn, tokenChars)) ==> alwaysTokenFormOnlyForTokenServers(\result)
  //@ ensures (inv(signIn) && canSubmitToken(signIn, tokenChars)) ==> alwaysAccessLinkOnlyForAccessServers(\result)
  //@ ensures (inv(signIn) && canSubmitToken(signIn, tokenChars)) ==> stepSignInFollowsAnAcceptedAnswer(signIn, "submitToken", \result)
  //@ ensures (inv(signIn) && canSubmitToken(signIn, tokenChars)) ==> stepEndedSessionHoldsNoRoles(signIn, "submitToken", \result)
  return { ...signIn, phase: "Checking", method: "TokenCredential", secondFactor: false, roleCount: 0 };
}

/** Story: Sign in as myself / The token form accepts a pasted token and checks it again (spec/staffSignIn.md) @throws {never} */
//@ pure
export function sometimesAsksForAToken(signIn: StaffSignIn): boolean {
  return signIn.phase === "AskingToken";
}

/** Story: Sign in as myself / A single sign-on viewer signs in again through Cloudflare Access (spec/staffSignIn.md) @throws {never} */
//@ pure
export function canSignInAgain(signIn: StaffSignIn): boolean {
  return signIn.phase === "AskingAccess" || signIn.phase === "NeedsSecondFactor" || (signIn.phase === "NoStaffRole" && signIn.method === "AccessCredential");
}

/** Story: Sign in as myself / A single sign-on viewer signs in again through Cloudflare Access (spec/staffSignIn.md) @throws {never} */
//@ pure
export function signInAgain(signIn: StaffSignIn): StaffSignIn {
  //@ ensures (inv(signIn) && canSignInAgain(signIn)) ==> alwaysAddressHoldsNoTokenAfterOpening(\result)
  //@ ensures (inv(signIn) && canSignInAgain(signIn)) ==> alwaysSignedInHoldsARole(\result)
  //@ ensures (inv(signIn) && canSignInAgain(signIn)) ==> alwaysSignedInNamesItsMethod(\result)
  //@ ensures (inv(signIn) && canSignInAgain(signIn)) ==> alwaysAccessSessionHasASecondFactor(\result)
  //@ ensures (inv(signIn) && canSignInAgain(signIn)) ==> alwaysTokenFormOnlyForTokenServers(\result)
  //@ ensures (inv(signIn) && canSignInAgain(signIn)) ==> alwaysAccessLinkOnlyForAccessServers(\result)
  //@ ensures (inv(signIn) && canSignInAgain(signIn)) ==> stepSignInFollowsAnAcceptedAnswer(signIn, "signInAgain", \result)
  //@ ensures (inv(signIn) && canSignInAgain(signIn)) ==> stepEndedSessionHoldsNoRoles(signIn, "signInAgain", \result)
  return { ...signIn, phase: "Opening", secondFactor: false, roleCount: 0 };
}

/** Story: Sign in as myself / A single sign-on viewer signs in again through Cloudflare Access (spec/staffSignIn.md) @throws {never} */
//@ pure
export function sometimesAsksForAccess(signIn: StaffSignIn): boolean {
  return signIn.phase === "AskingAccess";
}

/** Story: Sign in as myself / A failed check can be tried again (spec/staffSignIn.md) @throws {never} */
//@ pure
export function canRetryCheck(signIn: StaffSignIn): boolean {
  return signIn.phase === "CheckFailed";
}

/** Story: Sign in as myself / A failed check can be tried again (spec/staffSignIn.md) @throws {never} */
//@ pure
export function retryCheck(signIn: StaffSignIn): StaffSignIn {
  //@ ensures (inv(signIn) && canRetryCheck(signIn)) ==> alwaysAddressHoldsNoTokenAfterOpening(\result)
  //@ ensures (inv(signIn) && canRetryCheck(signIn)) ==> alwaysSignedInHoldsARole(\result)
  //@ ensures (inv(signIn) && canRetryCheck(signIn)) ==> alwaysSignedInNamesItsMethod(\result)
  //@ ensures (inv(signIn) && canRetryCheck(signIn)) ==> alwaysAccessSessionHasASecondFactor(\result)
  //@ ensures (inv(signIn) && canRetryCheck(signIn)) ==> alwaysTokenFormOnlyForTokenServers(\result)
  //@ ensures (inv(signIn) && canRetryCheck(signIn)) ==> alwaysAccessLinkOnlyForAccessServers(\result)
  //@ ensures (inv(signIn) && canRetryCheck(signIn)) ==> stepSignInFollowsAnAcceptedAnswer(signIn, "retryCheck", \result)
  //@ ensures (inv(signIn) && canRetryCheck(signIn)) ==> stepEndedSessionHoldsNoRoles(signIn, "retryCheck", \result)
  return { ...signIn, phase: "Checking" };
}

/** Story: Sign in as myself / A failed check can be tried again (spec/staffSignIn.md) @throws {never} */
//@ pure
export function sometimesCheckFailed(signIn: StaffSignIn): boolean {
  return signIn.phase === "CheckFailed";
}

/** Story: Sign in as myself / The server serves data only to a single sign-on identity with a second factor (spec/staffSignIn.md) @throws {never} */
//@ pure
export function identityServed(viaAccess: boolean, secondFactorShown: boolean): boolean {
  return !viaAccess || secondFactorShown;
}

/** Story: Sign in as myself / The server serves data only to a single sign-on identity with a second factor (spec/staffSignIn.md) @throws {never} */
//@ pure
export function lawServedAccessIdentityIsSignedIn(secondFactorShown: boolean, grants: number): boolean {
  //@ ensures \result === true
  return !(grants > 0 && identityServed(true, secondFactorShown)) || phaseForAnswer("IdentityAccepted", true, secondFactorShown, grants) === "SignedIn";
}

/** Story: Sign in as myself / The server serves data only to a single sign-on identity with a second factor (spec/staffSignIn.md) @throws {never} */
//@ pure
export function lawAccessWithoutSecondFactorGetsNoData(grants: number): boolean {
  //@ ensures \result === true
  return !identityServed(true, false) && phaseForAnswer("IdentityAccepted", true, false, grants) !== "SignedIn";
}

/** Story: Sign in as myself / A second factor is the multi-factor method or two distinct methods (spec/staffSignIn.md) @throws {never} */
//@ pure
export function staffSecondFactorShown(multiFactorNamed: boolean, distinctMethods: number): boolean {
  return multiFactorNamed || distinctMethods >= staffSignInDistinctMethodsForSecondFactor;
}

/** Story: Sign in as myself / A second factor is the multi-factor method or two distinct methods (spec/staffSignIn.md) @throws {never} */
//@ pure
export function lawOneMethodAloneIsNoSecondFactor(distinctMethods: number): boolean {
  //@ ensures \result === true
  return !(distinctMethods <= 1) || !staffSecondFactorShown(false, distinctMethods);
}

/** Story: Sign in as myself / A second factor is the multi-factor method or two distinct methods (spec/staffSignIn.md) @throws {never} */
//@ pure
export function lawMultiFactorMethodIsSecondFactor(distinctMethods: number): boolean {
  //@ ensures \result === true
  return staffSecondFactorShown(true, distinctMethods);
}

/** Story: Keep my session bound to my roles / An expired sign-in or a changed role ends the signed-in phase (spec/staffSignIn.md) @throws {never} */
//@ pure
export function canEndSession(signIn: StaffSignIn): boolean {
  return signIn.phase === "SignedIn";
}

/** Story: Keep my session bound to my roles / An expired sign-in or a changed role ends the signed-in phase (spec/staffSignIn.md) @throws {never} */
//@ pure
export function endSession(signIn: StaffSignIn, roleRemoved: boolean): StaffSignIn {
  //@ ensures (inv(signIn) && canEndSession(signIn)) ==> alwaysAddressHoldsNoTokenAfterOpening(\result)
  //@ ensures (inv(signIn) && canEndSession(signIn)) ==> alwaysSignedInHoldsARole(\result)
  //@ ensures (inv(signIn) && canEndSession(signIn)) ==> alwaysSignedInNamesItsMethod(\result)
  //@ ensures (inv(signIn) && canEndSession(signIn)) ==> alwaysAccessSessionHasASecondFactor(\result)
  //@ ensures (inv(signIn) && canEndSession(signIn)) ==> alwaysTokenFormOnlyForTokenServers(\result)
  //@ ensures (inv(signIn) && canEndSession(signIn)) ==> alwaysAccessLinkOnlyForAccessServers(\result)
  //@ ensures (inv(signIn) && canEndSession(signIn)) ==> stepSignInFollowsAnAcceptedAnswer(signIn, "endSession", \result)
  //@ ensures (inv(signIn) && canEndSession(signIn)) ==> stepEndedSessionHoldsNoRoles(signIn, "endSession", \result)
  return { ...signIn, secondFactor: false, roleCount: 0, phase: roleRemoved ? "Checking" : (signIn.method === "AccessCredential" ? "AskingAccess" : "AskingToken") };
}

/** Story: Keep my session bound to my roles / An expired sign-in or a changed role ends the signed-in phase (spec/staffSignIn.md) @throws {never} */
//@ pure
export function stepEndedSessionHoldsNoRoles(before: StaffSignIn, via: string, after: StaffSignIn): boolean {
  return !(via === "endSession") || (after.roleCount === 0 && after.phase !== "SignedIn" && after.method === before.method);
}

/** Story: Keep my session bound to my roles / Each sign-in phase has one view (spec/staffSignIn.md) @throws {never} */
//@ pure
export function signInView(phase: SignInPhase): SignInView {
  return phase === "SignedIn" ? "ShowConsole" : (phase === "AskingToken" ? "ShowTokenForm" : (phase === "AskingAccess" ? "ShowAccessLink" : (phase === "NoStaffRole" ? "ShowNoRole" : (phase === "NeedsSecondFactor" ? "ShowSecondFactorNeeded" : (phase === "SiteRefused" ? "ShowSiteRefused" : (phase === "CheckFailed" ? "ShowRetry" : "ShowLoading"))))));
}

/** Story: Keep my session bound to my roles / Each sign-in phase has one view (spec/staffSignIn.md) @throws {never} */
//@ pure
export function lawConsoleShowsOnlyWhenSignedIn(phase: SignInPhase): boolean {
  //@ ensures \result === true
  return (signInView(phase) === "ShowConsole") === (phase === "SignedIn");
}

/** Story: Keep my session bound to my roles / Each sign-in phase has one view (spec/staffSignIn.md) @throws {never} */
//@ pure
export function lawTokenFormOnlyWhenAskingForAToken(phase: SignInPhase): boolean {
  //@ ensures \result === true
  return (signInView(phase) === "ShowTokenForm") === (phase === "AskingToken");
}

/** Story: Start a console that holds real data only behind single sign-on / Real data outside a local development setup needs Cloudflare Access (spec/staffSignIn.md) @throws {never} */
//@ pure
export function startRefused(realOnlyServer: boolean, remoteDatabase: boolean, platformEnv: PlatformEnv, accessOn: boolean): boolean {
  return !realOnlyServer && !remoteDatabase ? false : (platformEnv === "EnvUnset" || platformEnv === "EnvUnknown" ? true : (accessOn ? false : (platformEnv !== "EnvDev" ? true : remoteDatabase)));
}

/** Story: Start a console that holds real data only behind single sign-on / Real data outside a local development setup needs Cloudflare Access (spec/staffSignIn.md) @throws {never} */
//@ pure
export function tokensAccepted(accessOn: boolean): boolean {
  return !accessOn;
}

/** Story: Start a console that holds real data only behind single sign-on / Real data outside a local development setup needs Cloudflare Access (spec/staffSignIn.md) @throws {never} */
//@ pure
export function lawDeployedRealDataUsesAccess(remoteDatabase: boolean, platformEnv: PlatformEnv, accessOn: boolean): boolean {
  //@ ensures \result === true
  return !(platformEnv !== "EnvDev" && !startRefused(true, remoteDatabase, platformEnv, accessOn)) || accessOn;
}

/** Story: Start a console that holds real data only behind single sign-on / Real data outside a local development setup needs Cloudflare Access (spec/staffSignIn.md) @throws {never} */
//@ pure
export function lawRemoteDataUsesAccess(realOnlyServer: boolean, platformEnv: PlatformEnv, accessOn: boolean): boolean {
  //@ ensures \result === true
  return !(!startRefused(realOnlyServer, true, platformEnv, accessOn)) || accessOn;
}

/** Story: Start a console that holds real data only behind single sign-on / Real data outside a local development setup needs Cloudflare Access (spec/staffSignIn.md) @throws {never} */
//@ pure
export function lawRealDataNeedsAKnownEnvironment(remoteDatabase: boolean, accessOn: boolean): boolean {
  //@ ensures \result === true
  return startRefused(true, remoteDatabase, "EnvUnset", accessOn) && startRefused(true, remoteDatabase, "EnvUnknown", accessOn);
}

/** Story: Start a console that holds real data only behind single sign-on / Real data outside a local development setup needs Cloudflare Access (spec/staffSignIn.md) @throws {never} */
//@ pure
export function lawStartedRealDataTakesNoTokenOffThisMachine(realOnlyServer: boolean, platformEnv: PlatformEnv, accessOn: boolean): boolean {
  //@ ensures \result === true
  return !(!startRefused(realOnlyServer, true, platformEnv, accessOn)) || !tokensAccepted(accessOn);
}

/** Story: Start a console that holds real data only behind single sign-on / Real data outside a local development setup needs Cloudflare Access (spec/staffSignIn.md) @throws {never} */
//@ pure
export function lawLocalSimulationNeedsNothing(platformEnv: PlatformEnv, accessOn: boolean): boolean {
  //@ ensures \result === true
  return !startRefused(false, false, platformEnv, accessOn);
}

/** Story: Start a console that holds real data only behind single sign-on / A deployed console with real data needs a durable audit log (spec/staffSignIn.md) @throws {never} */
//@ pure
export function startNeedsDurableAudit(realOnlyServer: boolean, remoteDatabase: boolean, platformEnv: PlatformEnv, auditDurable: boolean): boolean {
  return (realOnlyServer || remoteDatabase) && (platformEnv === "EnvStaging" || platformEnv === "EnvProduction") && !auditDurable;
}

/** Story: Start a console that holds real data only behind single sign-on / A deployed console with real data needs a durable audit log (spec/staffSignIn.md) @throws {never} */
//@ pure
export function lawDeployedRealDataKeepsAuditDurable(realOnlyServer: boolean, remoteDatabase: boolean, platformEnv: PlatformEnv): boolean {
  //@ ensures \result === true
  return !((realOnlyServer || remoteDatabase) && (platformEnv === "EnvStaging" || platformEnv === "EnvProduction")) || startNeedsDurableAudit(realOnlyServer, remoteDatabase, platformEnv, false);
}

/** Story: Start a console that holds real data only behind single sign-on / A deployed console with real data needs a durable audit log (spec/staffSignIn.md) @throws {never} */
//@ pure
export function lawLocalSimulationNeedsNoAuditDatabase(platformEnv: PlatformEnv, auditDurable: boolean): boolean {
  //@ ensures \result === true
  return !startNeedsDurableAudit(false, false, platformEnv, auditDurable);
}

function adapter_field_staffSignIn(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: StaffSignIn, event: Event): boolean {
  if (event.type === "openConsole") return canOpenConsole(current);
  if (event.type === "answerIdentity") return canAnswerIdentity(current, event.grants);
  if (event.type === "submitToken") return canSubmitToken(current, event.tokenChars);
  if (event.type === "signInAgain") return canSignInAgain(current);
  if (event.type === "retryCheck") return canRetryCheck(current);
  if (event.type === "endSession") return canEndSession(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: StaffSignIn, event: Event): StaffSignIn {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "openConsole") return canOpenConsole(current) ? openConsole(current, event.tokenFound) : current;
  if (event.type === "answerIdentity") return canAnswerIdentity(current, event.grants) ? answerIdentity(current, event.answer, event.viaAccess, event.secondFactorShown, event.grants) : current;
  if (event.type === "submitToken") return canSubmitToken(current, event.tokenChars) ? submitToken(current, event.tokenChars) : current;
  if (event.type === "signInAgain") return canSignInAgain(current) ? signInAgain(current) : current;
  if (event.type === "retryCheck") return canRetryCheck(current) ? retryCheck(current) : current;
  if (event.type === "endSession") return canEndSession(current) ? endSession(current, event.roleRemoved) : current;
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
    if (type === "openConsole") { const r0 = Object.hasOwn(raw, "tokenFound") ? raw["tokenFound"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "openConsole", tokenFound: p0 }; }
    if (type === "answerIdentity") { const r0 = Object.hasOwn(raw, "answer") ? raw["answer"] : undefined; const p0 = (r0 === "IdentityAccepted" || r0 === "SignInNeeded" || r0 === "IdentityWithoutRole" || r0 === "SiteNotAllowed" || r0 === "ServerUnreachable") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "viaAccess") ? raw["viaAccess"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "secondFactorShown") ? raw["secondFactorShown"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "grants") ? raw["grants"] : undefined; const p3 = typeof r3 === "number" && Number.isSafeInteger(r3) ? r3 + 0 : undefined; if (p3 === undefined) return undefined; return { type: "answerIdentity", answer: p0, viaAccess: p1, secondFactorShown: p2, grants: p3 }; }
    if (type === "submitToken") { const r0 = Object.hasOwn(raw, "tokenChars") ? raw["tokenChars"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; return { type: "submitToken", tokenChars: p0 }; }
    if (type === "signInAgain") return { type: "signInAgain" };
    if (type === "retryCheck") return { type: "retryCheck" };
    if (type === "endSession") { const r0 = Object.hasOwn(raw, "roleRemoved") ? raw["roleRemoved"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "endSession", roleRemoved: p0 }; }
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
export function parseState(x: unknown): StaffSignIn | undefined {
  try {
    const parse_StaffSignIn = (v: unknown): StaffSignIn | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 5) return undefined; const f0_r0 = adapter_field_staffSignIn(o0, "phase"); const f0_v0 = (f0_r0 === "Opening" || f0_r0 === "Checking" || f0_r0 === "AskingToken" || f0_r0 === "AskingAccess" || f0_r0 === "SignedIn" || f0_r0 === "NoStaffRole" || f0_r0 === "NeedsSecondFactor" || f0_r0 === "SiteRefused" || f0_r0 === "CheckFailed") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_staffSignIn(o0, "method"); const f0_v1 = (f0_r1 === "NoCredential" || f0_r1 === "TokenCredential" || f0_r1 === "AccessCredential") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_staffSignIn(o0, "tokenInAddress"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_staffSignIn(o0, "secondFactor"); const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_staffSignIn(o0, "roleCount"); const f0_v4 = typeof f0_r4 === "number" && Number.isSafeInteger(f0_r4) ? f0_r4 + 0 : undefined; if (f0_v4 === undefined) return undefined; return { phase: f0_v0, method: f0_v1, tokenInAddress: f0_v2, secondFactor: f0_v3, roleCount: f0_v4 }; };
    const parsed: StaffSignIn | undefined = parse_StaffSignIn(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): StaffSignIn {
  //@ ensures inv(\result)
  return initial;
}
