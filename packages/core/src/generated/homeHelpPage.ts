// GENERATED from spec/homeHelpPage.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type OneStepKind as oneStepPage_OneStepKind, type StepNotice as oneStepPage_StepNotice, type StepSession as oneStepPage_StepSession, type CloudReturn as oneStepPage_CloudReturn, type SignInAuth as oneStepPage_SignInAuth, type SignInStage as oneStepPage_SignInStage, type SignInPending as oneStepPage_SignInPending, type SignInCheck as oneStepPage_SignInCheck, type SignInError as oneStepPage_SignInError, type StepSignIn as oneStepPage_StepSignIn, type SignInLookup as oneStepPage_SignInLookup, type SignInAnswer as oneStepPage_SignInAnswer, type SignInAttemptKind as oneStepPage_SignInAttemptKind, type SignInAttempt as oneStepPage_SignInAttempt, oneStepIsPhoto as oneStepPage_oneStepIsPhoto, oneStepOnSite as oneStepPage_oneStepOnSite, lawPhotoUploadOnlyOnLove as oneStepPage_lawPhotoUploadOnlyOnLove, lawPhotoStepsOnlyOnLove as oneStepPage_lawPhotoStepsOnlyOnLove, lawHomeHelpOnlyOnHub as oneStepPage_lawHomeHelpOnlyOnHub, lawPhoneChangeOnEverySite as oneStepPage_lawPhoneChangeOnEverySite, lawLanesOnEverySite as oneStepPage_lawLanesOnEverySite, lawConnectOnEverySite as oneStepPage_lawConnectOnEverySite, photoPagePurposeHeader as oneStepPage_photoPagePurposeHeader, photoPagePurpose as oneStepPage_photoPagePurpose, lawOnlyPhotoLinkPagesNameAPurpose as oneStepPage_lawOnlyPhotoLinkPagesNameAPurpose, oneStepNeedsSignIn as oneStepPage_oneStepNeedsSignIn, oneStepLinkInFragment as oneStepPage_oneStepLinkInFragment, oneStepLinkMayBeKept as oneStepPage_oneStepLinkMayBeKept, lawPhotoTokenIsNeverKept as oneStepPage_lawPhotoTokenIsNeverKept, lawKeptLinkIsInTheFragment as oneStepPage_lawKeptLinkIsInTheFragment, oneStepNoticeShown as oneStepPage_oneStepNoticeShown, noticeForSession as oneStepPage_noticeForSession, lawSignedInHasNoNotice as oneStepPage_lawSignedInHasNoNotice, noticeForCloudReturn as oneStepPage_noticeForCloudReturn, noticeOnOpen as oneStepPage_noticeOnOpen, lawEveryCloudErrorShowsANotice as oneStepPage_lawEveryCloudErrorShowsANotice, lawSessionHidesTheCloudError as oneStepPage_lawSessionHidesTheCloudError, retryMinutesShown as oneStepPage_retryMinutesShown, lawRetryIsAtLeastOneMinute as oneStepPage_lawRetryIsAtLeastOneMinute, lawRetryIsNeverShorterThanTheWait as oneStepPage_lawRetryIsNeverShorterThanTheWait, signInStart as oneStepPage_signInStart, signInAttemptNone as oneStepPage_signInAttemptNone, signInAuthFor as oneStepPage_signInAuthFor, signInCheckFor as oneStepPage_signInCheckFor, signInShowsNumberForm as oneStepPage_signInShowsNumberForm, signInShowsCloudButton as oneStepPage_signInShowsCloudButton, signInWaiting as oneStepPage_signInWaiting, lawOnlyCloudLookupUsesCloud as oneStepPage_lawOnlyCloudLookupUsesCloud, lawCheckOnlyWithTextCodes as oneStepPage_lawCheckOnlyWithTextCodes, signInAttemptAllowed as oneStepPage_signInAttemptAllowed, signInBusy as oneStepPage_signInBusy, signInCodeAccepted as oneStepPage_signInCodeAccepted, signInSpent as oneStepPage_signInSpent, signInStartError as oneStepPage_signInStartError, signInSettledError as oneStepPage_signInSettledError, signInMove as oneStepPage_signInMove, lawCodeNeedsFourToEightDigits as oneStepPage_lawCodeNeedsFourToEightDigits, lawInvalidNumberIsNeverSent as oneStepPage_lawInvalidNumberIsNeverSent, lawEveryStartAnswerSpendsTheCheck as oneStepPage_lawEveryStartAnswerSpendsTheCheck, lawShortCodeIsNeverSent as oneStepPage_lawShortCodeIsNeverSent, signInAgain as oneStepPage_signInAgain, lawSignInAgainKeepsTheMode as oneStepPage_lawSignInAgainKeepsTheMode, signInConsistent as oneStepPage_signInConsistent, lawEveryAllowedMoveStaysConsistent as oneStepPage_lawEveryAllowedMoveStaysConsistent, lawSignInAgainIsConsistent as oneStepPage_lawSignInAgainIsConsistent } from "./oneStepPage.ts";
import { type AppKey as brandIdentity_AppKey, type JoinMode as brandIdentity_JoinMode, type Accent as brandIdentity_Accent, type LogoMark as brandIdentity_LogoMark, type Brand as brandIdentity_Brand, type AccentTokens as brandIdentity_AccentTokens, type Surface as brandIdentity_Surface, type SharedPart as brandIdentity_SharedPart, type StateColor as brandIdentity_StateColor, type MarkFill as brandIdentity_MarkFill, type ColorScheme as brandIdentity_ColorScheme } from "./brandIdentity.ts";

/** Story: Open the home-help step from my link / The page reads the plan code and the revision from the fragment, and a bad link stops the page (spec/homeHelpPage.md) */
export type HelpScreen = "HelpOpening" | "HelpBadLink" | "HelpLoading" | "HelpSignIn" | "HelpChecking" | "HelpChoose" | "HelpAddress" | "HelpSaved" | "HelpRevealed" | "HelpRemoved" | "HelpClosed" | "HelpUnavailable";
/** Story: Open the home-help step from my link / The page reads the plan code and the revision from the fragment, and a bad link stops the page (spec/homeHelpPage.md) */
export type HelpPending = "HelpIdle" | "HelpSubmitting" | "HelpRevealing" | "HelpRevoking";
/** Story: Open the home-help step from my link / The page reads the plan code and the revision from the fragment, and a bad link stops the page (spec/homeHelpPage.md) */
export type HelpError = "HelpNoError" | "HelpAddressEmpty" | "HelpAddressTooLong" | "HelpAddressBadChars" | "HelpTryLater" | "HelpRequestFailed";
/** Story: Open the home-help step from my link / The page reads the plan code and the revision from the fragment, and a bad link stops the page (spec/homeHelpPage.md) */
export type HelpRole = "HelpRoleUnknown" | "HelpRoleRequester" | "HelpRoleHelper";
/** Story: Open the home-help step from my link / The page reads the plan code and the revision from the fragment, and a bad link stops the page (spec/homeHelpPage.md) */
export type HelpLinkSource = "LinkFromAddress" | "LinkFromKept" | "LinkMissing";
/** Story: Open the home-help step from my link / The page reads the plan code and the revision from the fragment, and a bad link stops the page (spec/homeHelpPage.md) */
export type HelpPlanCode = "PlanCodeShort" | "PlanCodeUuid" | "PlanCodeBad";
/** Story: Open the home-help step from my link / The page reads the plan code and the revision from the fragment, and a bad link stops the page (spec/homeHelpPage.md) */
export interface HomeHelpPage { screen: HelpScreen; signIn: oneStepPage_StepSignIn; pending: HelpPending; error: HelpError; notice: oneStepPage_StepNotice; role: HelpRole; linkKept: boolean; addressHeld: boolean }
/** Story: Open the home-help step from my link / The page reads the session and shows the choice step or the sign-in step (spec/homeHelpPage.md) */
export type HelpStatus = "StatusRequester" | "StatusRequesterSaved" | "StatusHelper" | "StatusClosed" | "StatusUnknown";
/** Story: Add or remove my address as the requester / Only an address that passes the check goes to the server (spec/homeHelpPage.md) */
export type HelpAddressCheck = "AddressOk" | "AddressEmpty" | "AddressTooLong" | "AddressBadChars";
/** Story: See the result of each action / The server answer decides the result step (spec/homeHelpPage.md) */
export type HelpVenueAnswer = "VenueStored" | "VenueRevealed" | "VenueRemoved" | "VenueSignedOut" | "VenueClosed" | "VenueNotWired" | "VenueServerError" | "VenueFailed" | "VenueUnreachable";
/** Story: Add or remove my address as the requester / The choice step offers only the actions that the role allows (spec/homeHelpPage.md) */
export type MayAddHelpRole = Extract<HelpRole, "HelpRoleUnknown" | "HelpRoleRequester">;
/** Story: Add or remove my address as the requester / The choice step offers only the actions that the role allows (spec/homeHelpPage.md) */
export type MayShowHelpRole = Extract<HelpRole, "HelpRoleUnknown" | "HelpRoleHelper">;
/** Story: Add or remove my address as the requester / The choice step offers only the actions that the role allows (spec/homeHelpPage.md) */
export type MayRemoveHelpRole = Extract<HelpRole, "HelpRoleUnknown" | "HelpRoleRequester">;

/** One variant per transition in the spec. */
export type Event =
  | { type: "openHomeHelpPage"; source: HelpLinkSource; wellFormed: boolean }
  | { type: "homeHelpLoaded"; session: oneStepPage_StepSession; status: HelpStatus; cloudReturn: oneStepPage_CloudReturn }
  | { type: "moveSignIn"; attempt: oneStepPage_SignInAttempt }
  | { type: "homeHelpSessionRead"; session: oneStepPage_StepSession; status: HelpStatus }
  | { type: "chooseAdd" }
  | { type: "backToChoices" }
  | { type: "submitAddress"; addressCheck: HelpAddressCheck }
  | { type: "askRevoke" }
  | { type: "askReveal" }
  | { type: "answerVenue"; venueAnswer: HelpVenueAnswer };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/homeHelpPage.md","transitions":{"openHomeHelpPage":"Story: Open the home-help step from my link / The page reads the plan code and the revision from the fragment, and a bad link stops the page","homeHelpLoaded":"Story: Open the home-help step from my link / The page reads the session and shows the choice step or the sign-in step","moveSignIn":"Story: Confirm my number on the home-help page / The page signs the person in with the shared sign-in steps and keeps the link for Cloud sign-in","homeHelpSessionRead":"Story: Confirm my number on the home-help page / After sign-in the page reads the session again","chooseAdd":"Story: Add or remove my address as the requester / The choice step offers only the actions that the role allows","backToChoices":"Story: Add or remove my address as the requester / The choice step offers only the actions that the role allows","submitAddress":"Story: Add or remove my address as the requester / Only an address that passes the check goes to the server","askRevoke":"Story: Add or remove my address as the requester / The requester can remove the address from the choice step or the saved step","askReveal":"Story: Read the address as a helper / The helper asks for the address, and only the answer to that request shows it","answerVenue":"Story: See the result of each action / The server answer decides the result step"},"guards":{"openHomeHelpPage":"Story: Open the home-help step from my link / The page reads the plan code and the revision from the fragment, and a bad link stops the page","homeHelpLoaded":"Story: Open the home-help step from my link / The page reads the session and shows the choice step or the sign-in step","moveSignIn":"Story: Confirm my number on the home-help page / The page signs the person in with the shared sign-in steps and keeps the link for Cloud sign-in","homeHelpSessionRead":"Story: Confirm my number on the home-help page / After sign-in the page reads the session again","chooseAdd":"Story: Add or remove my address as the requester / The choice step offers only the actions that the role allows","backToChoices":"Story: Add or remove my address as the requester / The choice step offers only the actions that the role allows","submitAddress":"Story: Add or remove my address as the requester / Only an address that passes the check goes to the server","askRevoke":"Story: Add or remove my address as the requester / The requester can remove the address from the choice step or the saved step","askReveal":"Story: Read the address as a helper / The helper asks for the address, and only the answer to that request shows it","answerVenue":"Story: See the result of each action / The server answer decides the result step"},"schemas":{"HelpScreen":"Story: Open the home-help step from my link / The page reads the plan code and the revision from the fragment, and a bad link stops the page","HelpPending":"Story: Open the home-help step from my link / The page reads the plan code and the revision from the fragment, and a bad link stops the page","HelpError":"Story: Open the home-help step from my link / The page reads the plan code and the revision from the fragment, and a bad link stops the page","HelpRole":"Story: Open the home-help step from my link / The page reads the plan code and the revision from the fragment, and a bad link stops the page","HelpLinkSource":"Story: Open the home-help step from my link / The page reads the plan code and the revision from the fragment, and a bad link stops the page","HelpPlanCode":"Story: Open the home-help step from my link / The page reads the plan code and the revision from the fragment, and a bad link stops the page","HomeHelpPage":"Story: Open the home-help step from my link / The page reads the plan code and the revision from the fragment, and a bad link stops the page","HelpStatus":"Story: Open the home-help step from my link / The page reads the session and shows the choice step or the sign-in step","HelpAddressCheck":"Story: Add or remove my address as the requester / Only an address that passes the check goes to the server","HelpVenueAnswer":"Story: See the result of each action / The server answer decides the result step","MayAddHelpRole":"Story: Add or remove my address as the requester / The choice step offers only the actions that the role allows","MayShowHelpRole":"Story: Add or remove my address as the requester / The choice step offers only the actions that the role allows","MayRemoveHelpRole":"Story: Add or remove my address as the requester / The choice step offers only the actions that the role allows"}};

/** Story: Open the home-help step from my link / The page reads the plan code and the revision from the fragment, and a bad link stops the page (spec/homeHelpPage.md) */
export const initial: HomeHelpPage = { screen: "HelpOpening", signIn: oneStepPage_signInStart, pending: "HelpIdle", error: "HelpNoError", notice: "NoStepNotice", role: "HelpRoleUnknown", linkKept: false, addressHeld: false };
/** Story: Open the home-help step from my link / The page reads the plan code and the revision from the fragment, and a bad link stops the page (spec/homeHelpPage.md) */
export const homeHelpRevisionMax: number = 2147483647;
/** Story: Open the home-help step from my link / The page reads the plan code and the revision from the fragment, and a bad link stops the page (spec/homeHelpPage.md) */
export const homeHelpRevisionDigitsMax: number = 10;
/** Story: Add or remove my address as the requester / Only an address that passes the check goes to the server (spec/homeHelpPage.md) */
export const homeHelpAddressMax: number = 300;

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: HomeHelpPage): boolean {
  return alwaysNoRequestWithoutLink(current) && alwaysSignInConsistent(current) && alwaysKeptOnlyForCloud(current) && alwaysAddressFormOnlyForAdder(current) && alwaysAddressOnlyWhenRevealed(current) && alwaysRequestBelongsToItsScreen(current) && alwaysActionsFitTheRole(current);
}

/** Story: Open the home-help step from my link / The page reads the plan code and the revision from the fragment, and a bad link stops the page (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function homeHelpRevisionAccepted(digitsOnly: boolean, digitCount: number, revision: number): boolean {
  return digitsOnly && digitCount >= 1 && digitCount <= homeHelpRevisionDigitsMax && revision >= 1 && revision <= homeHelpRevisionMax;
}

/** Story: Open the home-help step from my link / The page reads the plan code and the revision from the fragment, and a bad link stops the page (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function homeHelpLinkWellFormed(code: HelpPlanCode, revisionOk: boolean): boolean {
  return code !== "PlanCodeBad" && revisionOk;
}

/** Story: Open the home-help step from my link / The page reads the plan code and the revision from the fragment, and a bad link stops the page (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function canOpenHomeHelpPage(p: HomeHelpPage): boolean {
  return p.screen === "HelpOpening";
}

/** Story: Open the home-help step from my link / The page reads the plan code and the revision from the fragment, and a bad link stops the page (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function openHomeHelpPage(p: HomeHelpPage, source: HelpLinkSource, wellFormed: boolean): HomeHelpPage {
  //@ ensures (inv(p) && canOpenHomeHelpPage(p)) ==> alwaysNoRequestWithoutLink(\result)
  //@ ensures (inv(p) && canOpenHomeHelpPage(p)) ==> alwaysSignInConsistent(\result)
  //@ ensures (inv(p) && canOpenHomeHelpPage(p)) ==> alwaysKeptOnlyForCloud(\result)
  //@ ensures (inv(p) && canOpenHomeHelpPage(p)) ==> alwaysAddressFormOnlyForAdder(\result)
  //@ ensures (inv(p) && canOpenHomeHelpPage(p)) ==> alwaysAddressOnlyWhenRevealed(\result)
  //@ ensures (inv(p) && canOpenHomeHelpPage(p)) ==> alwaysRequestBelongsToItsScreen(\result)
  //@ ensures (inv(p) && canOpenHomeHelpPage(p)) ==> alwaysActionsFitTheRole(\result)
  //@ ensures (inv(p) && canOpenHomeHelpPage(p)) ==> stepBadLinkIsFinal(p, \result)
  //@ ensures (inv(p) && canOpenHomeHelpPage(p)) ==> stepLinkKeptOnlyWhenLeavingForCloud(p, "openHomeHelpPage", \result)
  //@ ensures (inv(p) && canOpenHomeHelpPage(p)) ==> stepAddressRevealedOnlyByReveal(p, "openHomeHelpPage", \result)
  //@ ensures (inv(p) && canOpenHomeHelpPage(p)) ==> stepOneRequestAtATime(p, \result)
  return source === "LinkMissing" || !wellFormed ? ({ ...p, screen: "HelpBadLink" } as HomeHelpPage) : ({ ...p, screen: "HelpLoading" } as HomeHelpPage);
}

/** Story: Open the home-help step from my link / The page reads the plan code and the revision from the fragment, and a bad link stops the page (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function lawRevisionWithinRange(digitsOnly: boolean, digitCount: number, revision: number): boolean {
  //@ ensures \result === true
  return !homeHelpRevisionAccepted(digitsOnly, digitCount, revision) || (revision >= 1 && revision <= homeHelpRevisionMax && digitCount <= homeHelpRevisionDigitsMax);
}

/** Story: Open the home-help step from my link / The page reads the plan code and the revision from the fragment, and a bad link stops the page (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function lawBadLinkNeverLoads(source: HelpLinkSource, wellFormed: boolean): boolean {
  //@ ensures \result === true
  return !(source === "LinkMissing" || !wellFormed) || openHomeHelpPage(initial, source, wellFormed).screen === "HelpBadLink";
}

/** Story: Open the home-help step from my link / The page reads the plan code and the revision from the fragment, and a bad link stops the page (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function lawBadPlanCodeIsNeverWellFormed(revisionOk: boolean): boolean {
  //@ ensures \result === true
  return !homeHelpLinkWellFormed("PlanCodeBad", revisionOk);
}

/** Story: Open the home-help step from my link / A page with a bad link sends no request and starts no sign-in (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function alwaysNoRequestWithoutLink(p: HomeHelpPage): boolean {
  return !(p.screen === "HelpOpening" || p.screen === "HelpBadLink") || (p.pending === "HelpIdle" && equal_homeHelpPage(p.signIn, oneStepPage_signInStart) && p.role === "HelpRoleUnknown" && !p.linkKept);
}

/** Story: Open the home-help step from my link / A page with a bad link sends no request and starts no sign-in (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function stepBadLinkIsFinal(before: HomeHelpPage, after: HomeHelpPage): boolean {
  return !(before.screen === "HelpBadLink") || equal_homeHelpPage(after, before);
}

/** Story: Open the home-help step from my link / The page reads the session and shows the choice step or the sign-in step (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function helpRoleOf(status: HelpStatus): HelpRole {
  return status === "StatusRequester" || status === "StatusRequesterSaved" ? "HelpRoleRequester" : (status === "StatusHelper" ? "HelpRoleHelper" : "HelpRoleUnknown");
}

/** Story: Open the home-help step from my link / The page reads the session and shows the choice step or the sign-in step (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function helpScreenOf(status: HelpStatus): HelpScreen {
  return status === "StatusRequester" ? "HelpAddress" : (status === "StatusRequesterSaved" ? "HelpSaved" : (status === "StatusClosed" ? "HelpClosed" : "HelpChoose"));
}

/** Story: Open the home-help step from my link / The page reads the session and shows the choice step or the sign-in step (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function lawHelperNeverGetsTheForm(status: HelpStatus): boolean {
  //@ ensures \result === true
  return !(helpRoleOf(status) === "HelpRoleHelper") || helpScreenOf(status) !== "HelpAddress";
}

/** Story: Open the home-help step from my link / The page reads the session and shows the choice step or the sign-in step (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function lawStatusGivesTheAddressToNobody(status: HelpStatus): boolean {
  //@ ensures \result === true
  return helpScreenOf(status) !== "HelpRevealed";
}

/** Story: Open the home-help step from my link / The page reads the session and shows the choice step or the sign-in step (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function lawOnlyAClosedStatusCloses(status: HelpStatus): boolean {
  //@ ensures \result === true
  return (helpScreenOf(status) === "HelpClosed") === (status === "StatusClosed");
}

/** Story: Open the home-help step from my link / The page reads the session and shows the choice step or the sign-in step (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function canHomeHelpLoaded(p: HomeHelpPage): boolean {
  return p.screen === "HelpLoading";
}

/** Story: Open the home-help step from my link / The page reads the session and shows the choice step or the sign-in step (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function homeHelpLoaded(p: HomeHelpPage, session: oneStepPage_StepSession, status: HelpStatus, cloudReturn: oneStepPage_CloudReturn): HomeHelpPage {
  //@ ensures (inv(p) && canHomeHelpLoaded(p)) ==> alwaysNoRequestWithoutLink(\result)
  //@ ensures (inv(p) && canHomeHelpLoaded(p)) ==> alwaysSignInConsistent(\result)
  //@ ensures (inv(p) && canHomeHelpLoaded(p)) ==> alwaysKeptOnlyForCloud(\result)
  //@ ensures (inv(p) && canHomeHelpLoaded(p)) ==> alwaysAddressFormOnlyForAdder(\result)
  //@ ensures (inv(p) && canHomeHelpLoaded(p)) ==> alwaysAddressOnlyWhenRevealed(\result)
  //@ ensures (inv(p) && canHomeHelpLoaded(p)) ==> alwaysRequestBelongsToItsScreen(\result)
  //@ ensures (inv(p) && canHomeHelpLoaded(p)) ==> alwaysActionsFitTheRole(\result)
  //@ ensures (inv(p) && canHomeHelpLoaded(p)) ==> stepBadLinkIsFinal(p, \result)
  //@ ensures (inv(p) && canHomeHelpLoaded(p)) ==> stepLinkKeptOnlyWhenLeavingForCloud(p, "homeHelpLoaded", \result)
  //@ ensures (inv(p) && canHomeHelpLoaded(p)) ==> stepAddressRevealedOnlyByReveal(p, "homeHelpLoaded", \result)
  //@ ensures (inv(p) && canHomeHelpLoaded(p)) ==> stepOneRequestAtATime(p, \result)
  return session === "SessionSignedIn" ? ({ ...p, screen: helpScreenOf(status), role: helpRoleOf(status), notice: "NoStepNotice" } as HomeHelpPage) : ({ ...p, screen: "HelpSignIn", notice: oneStepPage_noticeOnOpen(session, cloudReturn) } as HomeHelpPage);
}

/** Story: Open the home-help step from my link / The page reads the session and shows the choice step or the sign-in step (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function helpWaiting(p: HomeHelpPage): boolean {
  return p.screen === "HelpOpening" || p.screen === "HelpLoading" || p.screen === "HelpChecking";
}

/** Story: Confirm my number on the home-help page / The page signs the person in with the shared sign-in steps and keeps the link for Cloud sign-in (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function canMoveSignIn(p: HomeHelpPage, attempt: oneStepPage_SignInAttempt): boolean {
  return oneStepPage_signInAttemptAllowed(p.signIn, attempt) && p.screen === "HelpSignIn";
}

/** Story: Confirm my number on the home-help page / The page signs the person in with the shared sign-in steps and keeps the link for Cloud sign-in (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function moveSignIn(p: HomeHelpPage, attempt: oneStepPage_SignInAttempt): HomeHelpPage {
  //@ ensures (inv(p) && canMoveSignIn(p, attempt)) ==> alwaysNoRequestWithoutLink(\result)
  //@ ensures (inv(p) && canMoveSignIn(p, attempt)) ==> alwaysSignInConsistent(\result)
  //@ ensures (inv(p) && canMoveSignIn(p, attempt)) ==> alwaysKeptOnlyForCloud(\result)
  //@ ensures (inv(p) && canMoveSignIn(p, attempt)) ==> alwaysAddressFormOnlyForAdder(\result)
  //@ ensures (inv(p) && canMoveSignIn(p, attempt)) ==> alwaysAddressOnlyWhenRevealed(\result)
  //@ ensures (inv(p) && canMoveSignIn(p, attempt)) ==> alwaysRequestBelongsToItsScreen(\result)
  //@ ensures (inv(p) && canMoveSignIn(p, attempt)) ==> alwaysActionsFitTheRole(\result)
  //@ ensures (inv(p) && canMoveSignIn(p, attempt)) ==> stepBadLinkIsFinal(p, \result)
  //@ ensures (inv(p) && canMoveSignIn(p, attempt)) ==> stepLinkKeptOnlyWhenLeavingForCloud(p, "moveSignIn", \result)
  //@ ensures (inv(p) && canMoveSignIn(p, attempt)) ==> stepAddressRevealedOnlyByReveal(p, "moveSignIn", \result)
  //@ ensures (inv(p) && canMoveSignIn(p, attempt)) ==> stepOneRequestAtATime(p, \result)
  const local_0: oneStepPage_StepSignIn = oneStepPage_signInMove(p.signIn, attempt);
  return { ...p, signIn: local_0, screen: local_0.stage === "SignInVerified" ? "HelpChecking" : p.screen, linkKept: local_0.stage === "SignInLeftForCloud" };
}

/** Story: Confirm my number on the home-help page / The page signs the person in with the shared sign-in steps and keeps the link for Cloud sign-in (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function alwaysSignInConsistent(p: HomeHelpPage): boolean {
  return oneStepPage_signInConsistent(p.signIn);
}

/** Story: Confirm my number on the home-help page / The page signs the person in with the shared sign-in steps and keeps the link for Cloud sign-in (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function alwaysKeptOnlyForCloud(p: HomeHelpPage): boolean {
  return !p.linkKept || p.signIn.stage === "SignInLeftForCloud";
}

/** Story: Confirm my number on the home-help page / The page signs the person in with the shared sign-in steps and keeps the link for Cloud sign-in (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function stepLinkKeptOnlyWhenLeavingForCloud(before: HomeHelpPage, via: string, after: HomeHelpPage): boolean {
  return !(after.linkKept && !before.linkKept) || via === "moveSignIn";
}

/** Story: Confirm my number on the home-help page / After sign-in the page reads the session again (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function canHomeHelpSessionRead(p: HomeHelpPage): boolean {
  return p.screen === "HelpChecking";
}

/** Story: Confirm my number on the home-help page / After sign-in the page reads the session again (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function homeHelpSessionRead(p: HomeHelpPage, session: oneStepPage_StepSession, status: HelpStatus): HomeHelpPage {
  //@ ensures (inv(p) && canHomeHelpSessionRead(p)) ==> alwaysNoRequestWithoutLink(\result)
  //@ ensures (inv(p) && canHomeHelpSessionRead(p)) ==> alwaysSignInConsistent(\result)
  //@ ensures (inv(p) && canHomeHelpSessionRead(p)) ==> alwaysKeptOnlyForCloud(\result)
  //@ ensures (inv(p) && canHomeHelpSessionRead(p)) ==> alwaysAddressFormOnlyForAdder(\result)
  //@ ensures (inv(p) && canHomeHelpSessionRead(p)) ==> alwaysAddressOnlyWhenRevealed(\result)
  //@ ensures (inv(p) && canHomeHelpSessionRead(p)) ==> alwaysRequestBelongsToItsScreen(\result)
  //@ ensures (inv(p) && canHomeHelpSessionRead(p)) ==> alwaysActionsFitTheRole(\result)
  //@ ensures (inv(p) && canHomeHelpSessionRead(p)) ==> stepBadLinkIsFinal(p, \result)
  //@ ensures (inv(p) && canHomeHelpSessionRead(p)) ==> stepLinkKeptOnlyWhenLeavingForCloud(p, "homeHelpSessionRead", \result)
  //@ ensures (inv(p) && canHomeHelpSessionRead(p)) ==> stepAddressRevealedOnlyByReveal(p, "homeHelpSessionRead", \result)
  //@ ensures (inv(p) && canHomeHelpSessionRead(p)) ==> stepOneRequestAtATime(p, \result)
  return session === "SessionSignedIn" ? ({ ...p, screen: helpScreenOf(status), role: helpRoleOf(status), notice: "NoStepNotice" } as HomeHelpPage) : ({ ...p, screen: "HelpSignIn", signIn: oneStepPage_signInAgain(p.signIn), linkKept: false, notice: session === "SessionUnreadable" ? "StepUnreachable" : "StepSessionEnded" } as HomeHelpPage);
}

/** Story: Add or remove my address as the requester / The choice step offers only the actions that the role allows (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function mayAdd(role: HelpRole): boolean {
  return role !== "HelpRoleHelper";
}

/** Story: Add or remove my address as the requester / The choice step offers only the actions that the role allows (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function mayShow(role: HelpRole): boolean {
  return role !== "HelpRoleRequester";
}

/** Story: Add or remove my address as the requester / The choice step offers only the actions that the role allows (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function mayRemove(role: HelpRole): boolean {
  return role !== "HelpRoleHelper";
}

/** Story: Add or remove my address as the requester / The choice step offers only the actions that the role allows (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function helpBusy(p: HomeHelpPage): boolean {
  return p.pending !== "HelpIdle";
}

/** Story: Add or remove my address as the requester / The choice step offers only the actions that the role allows (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function helpOffersAdd(p: HomeHelpPage): boolean {
  return p.screen === "HelpChoose" && mayAdd(p.role);
}

/** Story: Add or remove my address as the requester / The choice step offers only the actions that the role allows (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function helpOffersShow(p: HomeHelpPage): boolean {
  return p.screen === "HelpChoose" && mayShow(p.role);
}

/** Story: Add or remove my address as the requester / The choice step offers only the actions that the role allows (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function helpOffersRemove(p: HomeHelpPage): boolean {
  return (p.screen === "HelpChoose" || p.screen === "HelpSaved") && mayRemove(p.role);
}

/** Story: Add or remove my address as the requester / The choice step offers only the actions that the role allows (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function canChooseAdd(p: HomeHelpPage): boolean {
  return p.screen === "HelpChoose" && p.pending === "HelpIdle" && mayAdd(p.role);
}

/** Story: Add or remove my address as the requester / The choice step offers only the actions that the role allows (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function chooseAdd(p: HomeHelpPage): HomeHelpPage {
  //@ ensures (inv(p) && canChooseAdd(p)) ==> alwaysNoRequestWithoutLink(\result)
  //@ ensures (inv(p) && canChooseAdd(p)) ==> alwaysSignInConsistent(\result)
  //@ ensures (inv(p) && canChooseAdd(p)) ==> alwaysKeptOnlyForCloud(\result)
  //@ ensures (inv(p) && canChooseAdd(p)) ==> alwaysAddressFormOnlyForAdder(\result)
  //@ ensures (inv(p) && canChooseAdd(p)) ==> alwaysAddressOnlyWhenRevealed(\result)
  //@ ensures (inv(p) && canChooseAdd(p)) ==> alwaysRequestBelongsToItsScreen(\result)
  //@ ensures (inv(p) && canChooseAdd(p)) ==> alwaysActionsFitTheRole(\result)
  //@ ensures (inv(p) && canChooseAdd(p)) ==> stepBadLinkIsFinal(p, \result)
  //@ ensures (inv(p) && canChooseAdd(p)) ==> stepLinkKeptOnlyWhenLeavingForCloud(p, "chooseAdd", \result)
  //@ ensures (inv(p) && canChooseAdd(p)) ==> stepAddressRevealedOnlyByReveal(p, "chooseAdd", \result)
  //@ ensures (inv(p) && canChooseAdd(p)) ==> stepOneRequestAtATime(p, \result)
  return { ...p, screen: "HelpAddress", error: "HelpNoError", notice: "NoStepNotice" };
}

/** Story: Add or remove my address as the requester / The choice step offers only the actions that the role allows (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function canBackToChoices(p: HomeHelpPage): boolean {
  return p.screen === "HelpAddress" && p.pending === "HelpIdle";
}

/** Story: Add or remove my address as the requester / The choice step offers only the actions that the role allows (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function backToChoices(p: HomeHelpPage): HomeHelpPage {
  //@ ensures (inv(p) && canBackToChoices(p)) ==> alwaysNoRequestWithoutLink(\result)
  //@ ensures (inv(p) && canBackToChoices(p)) ==> alwaysSignInConsistent(\result)
  //@ ensures (inv(p) && canBackToChoices(p)) ==> alwaysKeptOnlyForCloud(\result)
  //@ ensures (inv(p) && canBackToChoices(p)) ==> alwaysAddressFormOnlyForAdder(\result)
  //@ ensures (inv(p) && canBackToChoices(p)) ==> alwaysAddressOnlyWhenRevealed(\result)
  //@ ensures (inv(p) && canBackToChoices(p)) ==> alwaysRequestBelongsToItsScreen(\result)
  //@ ensures (inv(p) && canBackToChoices(p)) ==> alwaysActionsFitTheRole(\result)
  //@ ensures (inv(p) && canBackToChoices(p)) ==> stepBadLinkIsFinal(p, \result)
  //@ ensures (inv(p) && canBackToChoices(p)) ==> stepLinkKeptOnlyWhenLeavingForCloud(p, "backToChoices", \result)
  //@ ensures (inv(p) && canBackToChoices(p)) ==> stepAddressRevealedOnlyByReveal(p, "backToChoices", \result)
  //@ ensures (inv(p) && canBackToChoices(p)) ==> stepOneRequestAtATime(p, \result)
  return { ...p, screen: "HelpChoose", error: "HelpNoError", notice: "NoStepNotice" };
}

/** Story: Add or remove my address as the requester / The choice step offers only the actions that the role allows (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function lawHelperCannotAdd(p: HomeHelpPage): boolean {
  //@ ensures \result === true
  return !(p.role === "HelpRoleHelper") || !canChooseAdd(p);
}

/** Story: Add or remove my address as the requester / The choice step offers only the actions that the role allows (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function alwaysAddressFormOnlyForAdder(p: HomeHelpPage): boolean {
  return !(p.screen === "HelpAddress") || mayAdd(p.role);
}

/** Story: Add or remove my address as the requester / Only an address that passes the check goes to the server (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function homeHelpAddressCheck(trimmedEmpty: boolean, charCount: number, byteCount: number, badChars: boolean): HelpAddressCheck {
  return trimmedEmpty ? "AddressEmpty" : (badChars ? "AddressBadChars" : (charCount > homeHelpAddressMax || byteCount > homeHelpAddressMax ? "AddressTooLong" : "AddressOk"));
}

/** Story: Add or remove my address as the requester / Only an address that passes the check goes to the server (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function addressError(addressCheck: HelpAddressCheck): HelpError {
  return addressCheck === "AddressEmpty" ? "HelpAddressEmpty" : (addressCheck === "AddressTooLong" ? "HelpAddressTooLong" : (addressCheck === "AddressBadChars" ? "HelpAddressBadChars" : "HelpNoError"));
}

/** Story: Add or remove my address as the requester / Only an address that passes the check goes to the server (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function canSubmitAddress(p: HomeHelpPage): boolean {
  return p.screen === "HelpAddress" && p.pending === "HelpIdle";
}

/** Story: Add or remove my address as the requester / Only an address that passes the check goes to the server (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function submitAddress(p: HomeHelpPage, addressCheck: HelpAddressCheck): HomeHelpPage {
  //@ ensures (inv(p) && canSubmitAddress(p)) ==> alwaysNoRequestWithoutLink(\result)
  //@ ensures (inv(p) && canSubmitAddress(p)) ==> alwaysSignInConsistent(\result)
  //@ ensures (inv(p) && canSubmitAddress(p)) ==> alwaysKeptOnlyForCloud(\result)
  //@ ensures (inv(p) && canSubmitAddress(p)) ==> alwaysAddressFormOnlyForAdder(\result)
  //@ ensures (inv(p) && canSubmitAddress(p)) ==> alwaysAddressOnlyWhenRevealed(\result)
  //@ ensures (inv(p) && canSubmitAddress(p)) ==> alwaysRequestBelongsToItsScreen(\result)
  //@ ensures (inv(p) && canSubmitAddress(p)) ==> alwaysActionsFitTheRole(\result)
  //@ ensures (inv(p) && canSubmitAddress(p)) ==> stepBadLinkIsFinal(p, \result)
  //@ ensures (inv(p) && canSubmitAddress(p)) ==> stepLinkKeptOnlyWhenLeavingForCloud(p, "submitAddress", \result)
  //@ ensures (inv(p) && canSubmitAddress(p)) ==> stepAddressRevealedOnlyByReveal(p, "submitAddress", \result)
  //@ ensures (inv(p) && canSubmitAddress(p)) ==> stepOneRequestAtATime(p, \result)
  return addressCheck === "AddressOk" ? ({ ...p, pending: "HelpSubmitting", error: "HelpNoError", notice: "NoStepNotice" } as HomeHelpPage) : ({ ...p, error: addressError(addressCheck) } as HomeHelpPage);
}

/** Story: Add or remove my address as the requester / Only an address that passes the check goes to the server (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function lawBadAddressIsNeverSent(p: HomeHelpPage, addressCheck: HelpAddressCheck): boolean {
  //@ ensures \result === true
  return !(addressCheck !== "AddressOk") || submitAddress(p, addressCheck).pending === p.pending;
}

/** Story: Add or remove my address as the requester / Only an address that passes the check goes to the server (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function lawAddressOverLimitIsRefused(charCount: number, byteCount: number, badChars: boolean): boolean {
  //@ ensures \result === true
  return !(charCount > homeHelpAddressMax || byteCount > homeHelpAddressMax) || homeHelpAddressCheck(false, charCount, byteCount, badChars) !== "AddressOk";
}

/** Story: Add or remove my address as the requester / Only an address that passes the check goes to the server (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function lawEmptyAddressIsRefused(charCount: number, byteCount: number, badChars: boolean): boolean {
  //@ ensures \result === true
  return homeHelpAddressCheck(true, charCount, byteCount, badChars) === "AddressEmpty";
}

/** Story: Add or remove my address as the requester / The requester can remove the address from the choice step or the saved step (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function canAskRevoke(p: HomeHelpPage): boolean {
  return (p.screen === "HelpChoose" || p.screen === "HelpSaved") && p.pending === "HelpIdle" && mayRemove(p.role);
}

/** Story: Add or remove my address as the requester / The requester can remove the address from the choice step or the saved step (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function askRevoke(p: HomeHelpPage): HomeHelpPage {
  //@ ensures (inv(p) && canAskRevoke(p)) ==> alwaysNoRequestWithoutLink(\result)
  //@ ensures (inv(p) && canAskRevoke(p)) ==> alwaysSignInConsistent(\result)
  //@ ensures (inv(p) && canAskRevoke(p)) ==> alwaysKeptOnlyForCloud(\result)
  //@ ensures (inv(p) && canAskRevoke(p)) ==> alwaysAddressFormOnlyForAdder(\result)
  //@ ensures (inv(p) && canAskRevoke(p)) ==> alwaysAddressOnlyWhenRevealed(\result)
  //@ ensures (inv(p) && canAskRevoke(p)) ==> alwaysRequestBelongsToItsScreen(\result)
  //@ ensures (inv(p) && canAskRevoke(p)) ==> alwaysActionsFitTheRole(\result)
  //@ ensures (inv(p) && canAskRevoke(p)) ==> stepBadLinkIsFinal(p, \result)
  //@ ensures (inv(p) && canAskRevoke(p)) ==> stepLinkKeptOnlyWhenLeavingForCloud(p, "askRevoke", \result)
  //@ ensures (inv(p) && canAskRevoke(p)) ==> stepAddressRevealedOnlyByReveal(p, "askRevoke", \result)
  //@ ensures (inv(p) && canAskRevoke(p)) ==> stepOneRequestAtATime(p, \result)
  return { ...p, pending: "HelpRevoking", error: "HelpNoError", notice: "NoStepNotice" };
}

/** Story: Read the address as a helper / The helper asks for the address, and only the answer to that request shows it (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function canAskReveal(p: HomeHelpPage): boolean {
  return p.screen === "HelpChoose" && p.pending === "HelpIdle" && mayShow(p.role);
}

/** Story: Read the address as a helper / The helper asks for the address, and only the answer to that request shows it (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function askReveal(p: HomeHelpPage): HomeHelpPage {
  //@ ensures (inv(p) && canAskReveal(p)) ==> alwaysNoRequestWithoutLink(\result)
  //@ ensures (inv(p) && canAskReveal(p)) ==> alwaysSignInConsistent(\result)
  //@ ensures (inv(p) && canAskReveal(p)) ==> alwaysKeptOnlyForCloud(\result)
  //@ ensures (inv(p) && canAskReveal(p)) ==> alwaysAddressFormOnlyForAdder(\result)
  //@ ensures (inv(p) && canAskReveal(p)) ==> alwaysAddressOnlyWhenRevealed(\result)
  //@ ensures (inv(p) && canAskReveal(p)) ==> alwaysRequestBelongsToItsScreen(\result)
  //@ ensures (inv(p) && canAskReveal(p)) ==> alwaysActionsFitTheRole(\result)
  //@ ensures (inv(p) && canAskReveal(p)) ==> stepBadLinkIsFinal(p, \result)
  //@ ensures (inv(p) && canAskReveal(p)) ==> stepLinkKeptOnlyWhenLeavingForCloud(p, "askReveal", \result)
  //@ ensures (inv(p) && canAskReveal(p)) ==> stepAddressRevealedOnlyByReveal(p, "askReveal", \result)
  //@ ensures (inv(p) && canAskReveal(p)) ==> stepOneRequestAtATime(p, \result)
  return { ...p, pending: "HelpRevealing", error: "HelpNoError", notice: "NoStepNotice" };
}

/** Story: Read the address as a helper / The helper asks for the address, and only the answer to that request shows it (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function alwaysAddressOnlyWhenRevealed(p: HomeHelpPage): boolean {
  return p.addressHeld === (p.screen === "HelpRevealed");
}

/** Story: Read the address as a helper / The helper asks for the address, and only the answer to that request shows it (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function stepAddressRevealedOnlyByReveal(before: HomeHelpPage, via: string, after: HomeHelpPage): boolean {
  return !(after.addressHeld && !before.addressHeld) || (via === "answerVenue" && before.pending === "HelpRevealing");
}

/** Story: Read the address as a helper / The helper asks for the address, and only the answer to that request shows it (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function lawRequesterCannotShow(p: HomeHelpPage): boolean {
  //@ ensures \result === true
  return !(p.role === "HelpRoleRequester") || !canAskReveal(p);
}

/** Story: Read the address as a helper / The helper asks for the address, and only the answer to that request shows it (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function lawEachOfferedActionIsEnabled(p: HomeHelpPage): boolean {
  //@ ensures \result === true
  return !(p.pending === "HelpIdle") || (helpOffersAdd(p) === canChooseAdd(p) && helpOffersShow(p) === canAskReveal(p) && helpOffersRemove(p) === canAskRevoke(p));
}

/** Story: See the result of each action / The server answer decides the result step (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function venueAnswerFits(pending: HelpPending, venueAnswer: HelpVenueAnswer): boolean {
  return (venueAnswer === "VenueStored" && pending === "HelpSubmitting") || (venueAnswer === "VenueRevealed" && pending === "HelpRevealing") || (venueAnswer === "VenueRemoved" && pending === "HelpRevoking");
}

/** Story: See the result of each action / The server answer decides the result step (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function canAnswerVenue(p: HomeHelpPage): boolean {
  return p.pending !== "HelpIdle";
}

/** Story: See the result of each action / The server answer decides the result step (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function answerVenue(p: HomeHelpPage, venueAnswer: HelpVenueAnswer): HomeHelpPage {
  //@ ensures (inv(p) && canAnswerVenue(p)) ==> alwaysNoRequestWithoutLink(\result)
  //@ ensures (inv(p) && canAnswerVenue(p)) ==> alwaysSignInConsistent(\result)
  //@ ensures (inv(p) && canAnswerVenue(p)) ==> alwaysKeptOnlyForCloud(\result)
  //@ ensures (inv(p) && canAnswerVenue(p)) ==> alwaysAddressFormOnlyForAdder(\result)
  //@ ensures (inv(p) && canAnswerVenue(p)) ==> alwaysAddressOnlyWhenRevealed(\result)
  //@ ensures (inv(p) && canAnswerVenue(p)) ==> alwaysRequestBelongsToItsScreen(\result)
  //@ ensures (inv(p) && canAnswerVenue(p)) ==> alwaysActionsFitTheRole(\result)
  //@ ensures (inv(p) && canAnswerVenue(p)) ==> stepBadLinkIsFinal(p, \result)
  //@ ensures (inv(p) && canAnswerVenue(p)) ==> stepLinkKeptOnlyWhenLeavingForCloud(p, "answerVenue", \result)
  //@ ensures (inv(p) && canAnswerVenue(p)) ==> stepAddressRevealedOnlyByReveal(p, "answerVenue", \result)
  //@ ensures (inv(p) && canAnswerVenue(p)) ==> stepOneRequestAtATime(p, \result)
  const local_1: HomeHelpPage = { ...p, pending: "HelpIdle" };
  return venueAnswerFits(p.pending, venueAnswer) && venueAnswer === "VenueStored" ? ({ ...local_1, screen: "HelpSaved", error: "HelpNoError" } as HomeHelpPage) : (venueAnswerFits(p.pending, venueAnswer) && venueAnswer === "VenueRevealed" ? ({ ...local_1, screen: "HelpRevealed", addressHeld: true, error: "HelpNoError" } as HomeHelpPage) : (venueAnswerFits(p.pending, venueAnswer) && venueAnswer === "VenueRemoved" ? ({ ...local_1, screen: "HelpRemoved", error: "HelpNoError" } as HomeHelpPage) : (venueAnswer === "VenueSignedOut" ? ({ ...local_1, screen: "HelpSignIn", signIn: oneStepPage_signInAgain(p.signIn), linkKept: false, notice: "StepSessionEnded", error: "HelpNoError" } as HomeHelpPage) : (venueAnswer === "VenueClosed" ? ({ ...local_1, screen: "HelpClosed", error: "HelpNoError" } as HomeHelpPage) : (venueAnswer === "VenueNotWired" ? ({ ...local_1, screen: "HelpUnavailable", error: "HelpNoError" } as HomeHelpPage) : (venueAnswer === "VenueServerError" ? ({ ...local_1, error: "HelpTryLater" } as HomeHelpPage) : (venueAnswer === "VenueUnreachable" ? ({ ...local_1, notice: "StepUnreachable", error: "HelpNoError" } as HomeHelpPage) : ({ ...local_1, error: "HelpRequestFailed" } as HomeHelpPage))))))));
}

/** Story: See the result of each action / The server answer decides the result step (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function lawMisfitAnswerIsAFailure(p: HomeHelpPage): boolean {
  //@ ensures \result === true
  return !(p.pending === "HelpRevealing") || answerVenue(p, "VenueStored").error === "HelpRequestFailed";
}

/** Story: Send each action only once / A request that waits for an answer refuses a second action (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function stepOneRequestAtATime(before: HomeHelpPage, after: HomeHelpPage): boolean {
  return !(after.pending !== "HelpIdle" && after.pending !== before.pending) || before.pending === "HelpIdle";
}

/** Story: Send each action only once / A request that waits for an answer refuses a second action (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function alwaysRequestBelongsToItsScreen(p: HomeHelpPage): boolean {
  return (!(p.pending === "HelpSubmitting") || p.screen === "HelpAddress") && (!(p.pending === "HelpRevealing") || p.screen === "HelpChoose") && (!(p.pending === "HelpRevoking") || (p.screen === "HelpChoose" || p.screen === "HelpSaved"));
}

/** Story: Send each action only once / A request that waits for an answer refuses a second action (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function alwaysActionsFitTheRole(p: HomeHelpPage): boolean {
  return (!(p.pending === "HelpSubmitting") || mayAdd(p.role)) && (!(p.pending === "HelpRevealing") || mayShow(p.role)) && (!(p.pending === "HelpRevoking") || mayRemove(p.role));
}

/** Story: Reach every outcome / A person can save, read or remove the address, find the step closed, or see each error (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function sometimesSaved(p: HomeHelpPage): boolean {
  return p.screen === "HelpSaved";
}

/** Story: Reach every outcome / A person can save, read or remove the address, find the step closed, or see each error (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function sometimesRevealed(p: HomeHelpPage): boolean {
  return p.screen === "HelpRevealed" && p.addressHeld;
}

/** Story: Reach every outcome / A person can save, read or remove the address, find the step closed, or see each error (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function sometimesRemoved(p: HomeHelpPage): boolean {
  return p.screen === "HelpRemoved";
}

/** Story: Reach every outcome / A person can save, read or remove the address, find the step closed, or see each error (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function sometimesClosed(p: HomeHelpPage): boolean {
  return p.screen === "HelpClosed";
}

/** Story: Reach every outcome / A person can save, read or remove the address, find the step closed, or see each error (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function sometimesUnavailable(p: HomeHelpPage): boolean {
  return p.screen === "HelpUnavailable";
}

/** Story: Reach every outcome / A person can save, read or remove the address, find the step closed, or see each error (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function sometimesBadLink(p: HomeHelpPage): boolean {
  return p.screen === "HelpBadLink";
}

/** Story: Reach every outcome / A person can save, read or remove the address, find the step closed, or see each error (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function sometimesLeftForCloud(p: HomeHelpPage): boolean {
  return p.signIn.stage === "SignInLeftForCloud" && p.linkKept;
}

/** Story: Reach every outcome / A person can save, read or remove the address, find the step closed, or see each error (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function sometimesTryLater(p: HomeHelpPage): boolean {
  return p.error === "HelpTryLater";
}

/** Story: Reach every outcome / A person can save, read or remove the address, find the step closed, or see each error (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function sometimesRequestFailed(p: HomeHelpPage): boolean {
  return p.error === "HelpRequestFailed";
}

/** Story: Reach every outcome / A person can save, read or remove the address, find the step closed, or see each error (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function sometimesAddressTooLong(p: HomeHelpPage): boolean {
  return p.screen === "HelpAddress" && p.error === "HelpAddressTooLong";
}

/** Story: Reach every outcome / A person can save, read or remove the address, find the step closed, or see each error (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function sometimesAddressEmpty(p: HomeHelpPage): boolean {
  return p.screen === "HelpAddress" && p.error === "HelpAddressEmpty";
}

/** Story: Reach every outcome / A person can save, read or remove the address, find the step closed, or see each error (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function sometimesAddressBadChars(p: HomeHelpPage): boolean {
  return p.screen === "HelpAddress" && p.error === "HelpAddressBadChars";
}

/** Story: Reach every outcome / A person can save, read or remove the address, find the step closed, or see each error (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function sometimesUnreachable(p: HomeHelpPage): boolean {
  return p.screen === "HelpChoose" && p.notice === "StepUnreachable";
}

/** Story: Reach every outcome / A person can save, read or remove the address, find the step closed, or see each error (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function sometimesSessionEnded(p: HomeHelpPage): boolean {
  return p.screen === "HelpSignIn" && p.notice === "StepSessionEnded";
}

/** Story: Reach every outcome / A person can save, read or remove the address, find the step closed, or see each error (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function sometimesSignedInAfterSignIn(p: HomeHelpPage): boolean {
  return p.screen === "HelpChoose" && p.signIn.stage === "SignInVerified";
}

/** Story: Reach every outcome / A person can save, read or remove the address, find the step closed, or see each error (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function sometimesKnownRoleRequester(p: HomeHelpPage): boolean {
  return p.screen === "HelpChoose" && p.role === "HelpRoleRequester";
}

/** Story: Reach every outcome / A person can save, read or remove the address, find the step closed, or see each error (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function sometimesKnownRoleHelper(p: HomeHelpPage): boolean {
  return p.screen === "HelpChoose" && p.role === "HelpRoleHelper";
}

/** Story: Reach every outcome / A person can save, read or remove the address, find the step closed, or see each error (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function sometimesRemovedAsKnownRequester(p: HomeHelpPage): boolean {
  return p.screen === "HelpRemoved" && p.role === "HelpRoleRequester";
}

/** Story: Reach every outcome / A person can save, read or remove the address, find the step closed, or see each error (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function sometimesSavedFromTheStatus(p: HomeHelpPage): boolean {
  return p.screen === "HelpSaved" && p.pending === "HelpIdle" && p.role === "HelpRoleRequester";
}

/** Story: Reach every outcome / A person can save, read or remove the address, find the step closed, or see each error (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function sometimesClosedFromTheStatus(p: HomeHelpPage): boolean {
  return p.screen === "HelpClosed" && p.role === "HelpRoleUnknown";
}

/** Story: Reach every outcome / A person can save, read or remove the address, find the step closed, or see each error (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function sometimesUnknownRole(p: HomeHelpPage): boolean {
  return p.screen === "HelpChoose" && p.role === "HelpRoleUnknown";
}

/** Story: Reach every outcome / A person can save, read or remove the address, find the step closed, or see each error (spec/homeHelpPage.md) @throws {never} */
//@ pure
export function sometimesCloudSignInRefused(p: HomeHelpPage): boolean {
  return p.screen === "HelpSignIn" && p.notice === "StepSignInRefused";
}

function adapter_field_homeHelpPage(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: HomeHelpPage, event: Event): boolean {
  if (event.type === "openHomeHelpPage") return canOpenHomeHelpPage(current);
  if (event.type === "homeHelpLoaded") return canHomeHelpLoaded(current);
  if (event.type === "moveSignIn") return canMoveSignIn(current, event.attempt);
  if (event.type === "homeHelpSessionRead") return canHomeHelpSessionRead(current);
  if (event.type === "chooseAdd") return canChooseAdd(current);
  if (event.type === "backToChoices") return canBackToChoices(current);
  if (event.type === "submitAddress") return canSubmitAddress(current);
  if (event.type === "askRevoke") return canAskRevoke(current);
  if (event.type === "askReveal") return canAskReveal(current);
  if (event.type === "answerVenue") return canAnswerVenue(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: HomeHelpPage, event: Event): HomeHelpPage {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "openHomeHelpPage") return canOpenHomeHelpPage(current) ? openHomeHelpPage(current, event.source, event.wellFormed) : current;
  if (event.type === "homeHelpLoaded") return canHomeHelpLoaded(current) ? homeHelpLoaded(current, event.session, event.status, event.cloudReturn) : current;
  if (event.type === "moveSignIn") return canMoveSignIn(current, event.attempt) ? moveSignIn(current, event.attempt) : current;
  if (event.type === "homeHelpSessionRead") return canHomeHelpSessionRead(current) ? homeHelpSessionRead(current, event.session, event.status) : current;
  if (event.type === "chooseAdd") return canChooseAdd(current) ? chooseAdd(current) : current;
  if (event.type === "backToChoices") return canBackToChoices(current) ? backToChoices(current) : current;
  if (event.type === "submitAddress") return canSubmitAddress(current) ? submitAddress(current, event.addressCheck) : current;
  if (event.type === "askRevoke") return canAskRevoke(current) ? askRevoke(current) : current;
  if (event.type === "askReveal") return canAskReveal(current) ? askReveal(current) : current;
  if (event.type === "answerVenue") return canAnswerVenue(current) ? answerVenue(current, event.venueAnswer) : current;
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
    const parse_oneStepPage_SignInAttempt = (v: unknown): oneStepPage_SignInAttempt | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const f0_r0 = Object.hasOwn(o0, "kind") ? o0["kind"] : undefined; const f0_v0 = (f0_r0 === "AttemptReadMode" || f0_r0 === "AttemptSubmitNumber" || f0_r0 === "AttemptAnswerStart" || f0_r0 === "AttemptSubmitCode" || f0_r0 === "AttemptAnswerVerify" || f0_r0 === "AttemptResend" || f0_r0 === "AttemptAnswerResend" || f0_r0 === "AttemptChangeNumber" || f0_r0 === "AttemptContinueCloud" || f0_r0 === "AttemptAnswerCloud" || f0_r0 === "AttemptSettleCheck" || f0_r0 === "AttemptExpireCheck") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "lookup") ? o0["lookup"] : undefined; const f0_v1 = (f0_r1 === "SignInLookupFailed" || f0_r1 === "SignInLookupOtp" || f0_r1 === "SignInLookupCloud") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "checkOn") ? o0["checkOn"] : undefined; const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "valid") ? o0["valid"] : undefined; const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "digits") ? o0["digits"] : undefined; const f0_v4 = typeof f0_r4 === "number" && Number.isSafeInteger(f0_r4) ? f0_r4 + 0 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = Object.hasOwn(o0, "answer") ? o0["answer"] : undefined; const f0_v5 = (f0_r5 === "SignInAnswerOk" || f0_r5 === "SignInAnswerRateLimited" || f0_r5 === "SignInAnswerCheckRejected" || f0_r5 === "SignInAnswerWrongCode" || f0_r5 === "SignInAnswerFailed") ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = Object.hasOwn(o0, "retryKnown") ? o0["retryKnown"] : undefined; const f0_v6 = typeof f0_r6 === "boolean" ? f0_r6 : undefined; if (f0_v6 === undefined) return undefined; const f0_r7 = Object.hasOwn(o0, "passed") ? o0["passed"] : undefined; const f0_v7 = typeof f0_r7 === "boolean" ? f0_r7 : undefined; if (f0_v7 === undefined) return undefined; return { kind: f0_v0, lookup: f0_v1, checkOn: f0_v2, valid: f0_v3, digits: f0_v4, answer: f0_v5, retryKnown: f0_v6, passed: f0_v7 }; };
    if (type === "openHomeHelpPage") { const r0 = Object.hasOwn(raw, "source") ? raw["source"] : undefined; const p0 = (r0 === "LinkFromAddress" || r0 === "LinkFromKept" || r0 === "LinkMissing") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "wellFormed") ? raw["wellFormed"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "openHomeHelpPage", source: p0, wellFormed: p1 }; }
    if (type === "homeHelpLoaded") { const r0 = Object.hasOwn(raw, "session") ? raw["session"] : undefined; const p0 = (r0 === "SessionSignedIn" || r0 === "SessionSignedOut" || r0 === "SessionUnreadable") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "status") ? raw["status"] : undefined; const p1 = (r1 === "StatusRequester" || r1 === "StatusRequesterSaved" || r1 === "StatusHelper" || r1 === "StatusClosed" || r1 === "StatusUnknown") ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "cloudReturn") ? raw["cloudReturn"] : undefined; const p2 = (r2 === "CloudReturnNone" || r2 === "CloudReturnExpired" || r2 === "CloudReturnRefused" || r2 === "CloudReturnUnavailable") ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "homeHelpLoaded", session: p0, status: p1, cloudReturn: p2 }; }
    if (type === "moveSignIn") { const r0 = Object.hasOwn(raw, "attempt") ? raw["attempt"] : undefined; const p0 = parse_oneStepPage_SignInAttempt(r0); if (p0 === undefined) return undefined; return { type: "moveSignIn", attempt: p0 }; }
    if (type === "homeHelpSessionRead") { const r0 = Object.hasOwn(raw, "session") ? raw["session"] : undefined; const p0 = (r0 === "SessionSignedIn" || r0 === "SessionSignedOut" || r0 === "SessionUnreadable") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "status") ? raw["status"] : undefined; const p1 = (r1 === "StatusRequester" || r1 === "StatusRequesterSaved" || r1 === "StatusHelper" || r1 === "StatusClosed" || r1 === "StatusUnknown") ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "homeHelpSessionRead", session: p0, status: p1 }; }
    if (type === "chooseAdd") return { type: "chooseAdd" };
    if (type === "backToChoices") return { type: "backToChoices" };
    if (type === "submitAddress") { const r0 = Object.hasOwn(raw, "addressCheck") ? raw["addressCheck"] : undefined; const p0 = (r0 === "AddressOk" || r0 === "AddressEmpty" || r0 === "AddressTooLong" || r0 === "AddressBadChars") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "submitAddress", addressCheck: p0 }; }
    if (type === "askRevoke") return { type: "askRevoke" };
    if (type === "askReveal") return { type: "askReveal" };
    if (type === "answerVenue") { const r0 = Object.hasOwn(raw, "venueAnswer") ? raw["venueAnswer"] : undefined; const p0 = (r0 === "VenueStored" || r0 === "VenueRevealed" || r0 === "VenueRemoved" || r0 === "VenueSignedOut" || r0 === "VenueClosed" || r0 === "VenueNotWired" || r0 === "VenueServerError" || r0 === "VenueFailed" || r0 === "VenueUnreachable") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "answerVenue", venueAnswer: p0 }; }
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
export function parseState(x: unknown): HomeHelpPage | undefined {
  try {
    const parse_oneStepPage_StepSignIn = (v: unknown): oneStepPage_StepSignIn | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 7) return undefined; const f0_r0 = adapter_field_homeHelpPage(o0, "auth"); const f0_v0 = (f0_r0 === "SignInModePending" || f0_r0 === "SignInOtp" || f0_r0 === "SignInCloud") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_homeHelpPage(o0, "stage"); const f0_v1 = (f0_r1 === "SignInNumber" || f0_r1 === "SignInCode" || f0_r1 === "SignInVerified" || f0_r1 === "SignInLeftForCloud") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_homeHelpPage(o0, "pending"); const f0_v2 = (f0_r2 === "SignInIdle" || f0_r2 === "SignInStarting" || f0_r2 === "SignInVerifying" || f0_r2 === "SignInResending" || f0_r2 === "SignInOpeningCloud") ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_homeHelpPage(o0, "check"); const f0_v3 = (f0_r3 === "NoCheck" || f0_r3 === "CheckRunning" || f0_r3 === "CheckPassed" || f0_r3 === "CheckBroken") ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_homeHelpPage(o0, "checkOn"); const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_homeHelpPage(o0, "error"); const f0_v5 = (f0_r5 === "SignInNoError" || f0_r5 === "SignInInvalidPhone" || f0_r5 === "SignInCheckPending" || f0_r5 === "SignInCheckFailed" || f0_r5 === "SignInCheckRejected" || f0_r5 === "SignInCheckAgain" || f0_r5 === "SignInRateLimited" || f0_r5 === "SignInCodeFormat" || f0_r5 === "SignInWrongCode" || f0_r5 === "SignInNewCodeSent" || f0_r5 === "SignInCloudUnavailable" || f0_r5 === "SignInRequestFailed") ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = adapter_field_homeHelpPage(o0, "retryKnown"); const f0_v6 = typeof f0_r6 === "boolean" ? f0_r6 : undefined; if (f0_v6 === undefined) return undefined; return { auth: f0_v0, stage: f0_v1, pending: f0_v2, check: f0_v3, checkOn: f0_v4, error: f0_v5, retryKnown: f0_v6 }; };
    const parse_HomeHelpPage = (v: unknown): HomeHelpPage | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 8) return undefined; const f0_r0 = adapter_field_homeHelpPage(o0, "screen"); const f0_v0 = (f0_r0 === "HelpOpening" || f0_r0 === "HelpBadLink" || f0_r0 === "HelpLoading" || f0_r0 === "HelpSignIn" || f0_r0 === "HelpChecking" || f0_r0 === "HelpChoose" || f0_r0 === "HelpAddress" || f0_r0 === "HelpSaved" || f0_r0 === "HelpRevealed" || f0_r0 === "HelpRemoved" || f0_r0 === "HelpClosed" || f0_r0 === "HelpUnavailable") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_homeHelpPage(o0, "signIn"); const f0_v1 = parse_oneStepPage_StepSignIn(f0_r1); if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_homeHelpPage(o0, "pending"); const f0_v2 = (f0_r2 === "HelpIdle" || f0_r2 === "HelpSubmitting" || f0_r2 === "HelpRevealing" || f0_r2 === "HelpRevoking") ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_homeHelpPage(o0, "error"); const f0_v3 = (f0_r3 === "HelpNoError" || f0_r3 === "HelpAddressEmpty" || f0_r3 === "HelpAddressTooLong" || f0_r3 === "HelpAddressBadChars" || f0_r3 === "HelpTryLater" || f0_r3 === "HelpRequestFailed") ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_homeHelpPage(o0, "notice"); const f0_v4 = (f0_r4 === "NoStepNotice" || f0_r4 === "StepUnreachable" || f0_r4 === "StepSessionEnded" || f0_r4 === "StepSignInAgain" || f0_r4 === "StepSignInExpired" || f0_r4 === "StepSignInRefused" || f0_r4 === "StepSignInUnavailable") ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_homeHelpPage(o0, "role"); const f0_v5 = (f0_r5 === "HelpRoleUnknown" || f0_r5 === "HelpRoleRequester" || f0_r5 === "HelpRoleHelper") ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = adapter_field_homeHelpPage(o0, "linkKept"); const f0_v6 = typeof f0_r6 === "boolean" ? f0_r6 : undefined; if (f0_v6 === undefined) return undefined; const f0_r7 = adapter_field_homeHelpPage(o0, "addressHeld"); const f0_v7 = typeof f0_r7 === "boolean" ? f0_r7 : undefined; if (f0_v7 === undefined) return undefined; return { screen: f0_v0, signIn: f0_v1, pending: f0_v2, error: f0_v3, notice: f0_v4, role: f0_v5, linkKept: f0_v6, addressHeld: f0_v7 }; };
    const parsed: HomeHelpPage | undefined = parse_HomeHelpPage(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): HomeHelpPage {
  //@ ensures inv(\result)
  return initial;
}

/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set). @throws {never} */
export function equal_homeHelpPage(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equal_homeHelpPage(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => Object.hasOwn(b, k) && equal_homeHelpPage((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
