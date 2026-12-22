// GENERATED from spec/lanesPage.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type OneStepKind as oneStepPage_OneStepKind, type StepNotice as oneStepPage_StepNotice, type StepSession as oneStepPage_StepSession, type CloudReturn as oneStepPage_CloudReturn, type SignInAuth as oneStepPage_SignInAuth, type SignInStage as oneStepPage_SignInStage, type SignInPending as oneStepPage_SignInPending, type SignInCheck as oneStepPage_SignInCheck, type SignInError as oneStepPage_SignInError, type StepSignIn as oneStepPage_StepSignIn, type SignInLookup as oneStepPage_SignInLookup, type SignInAnswer as oneStepPage_SignInAnswer, type SignInAttemptKind as oneStepPage_SignInAttemptKind, type SignInAttempt as oneStepPage_SignInAttempt, oneStepIsPhoto as oneStepPage_oneStepIsPhoto, oneStepOnSite as oneStepPage_oneStepOnSite, lawPhotoUploadOnlyOnLove as oneStepPage_lawPhotoUploadOnlyOnLove, lawPhotoStepsOnlyOnLove as oneStepPage_lawPhotoStepsOnlyOnLove, lawHomeHelpOnlyOnHub as oneStepPage_lawHomeHelpOnlyOnHub, lawPhoneChangeOnEverySite as oneStepPage_lawPhoneChangeOnEverySite, lawLanesOnEverySite as oneStepPage_lawLanesOnEverySite, lawConnectOnEverySite as oneStepPage_lawConnectOnEverySite, photoPagePurposeHeader as oneStepPage_photoPagePurposeHeader, photoPagePurpose as oneStepPage_photoPagePurpose, lawOnlyPhotoLinkPagesNameAPurpose as oneStepPage_lawOnlyPhotoLinkPagesNameAPurpose, oneStepNeedsSignIn as oneStepPage_oneStepNeedsSignIn, oneStepLinkInFragment as oneStepPage_oneStepLinkInFragment, oneStepLinkMayBeKept as oneStepPage_oneStepLinkMayBeKept, lawPhotoTokenIsNeverKept as oneStepPage_lawPhotoTokenIsNeverKept, lawKeptLinkIsInTheFragment as oneStepPage_lawKeptLinkIsInTheFragment, oneStepNoticeShown as oneStepPage_oneStepNoticeShown, noticeForSession as oneStepPage_noticeForSession, lawSignedInHasNoNotice as oneStepPage_lawSignedInHasNoNotice, noticeForCloudReturn as oneStepPage_noticeForCloudReturn, noticeOnOpen as oneStepPage_noticeOnOpen, lawEveryCloudErrorShowsANotice as oneStepPage_lawEveryCloudErrorShowsANotice, lawSessionHidesTheCloudError as oneStepPage_lawSessionHidesTheCloudError, retryMinutesShown as oneStepPage_retryMinutesShown, lawRetryIsAtLeastOneMinute as oneStepPage_lawRetryIsAtLeastOneMinute, lawRetryIsNeverShorterThanTheWait as oneStepPage_lawRetryIsNeverShorterThanTheWait, signInStart as oneStepPage_signInStart, signInAttemptNone as oneStepPage_signInAttemptNone, signInAuthFor as oneStepPage_signInAuthFor, signInCheckFor as oneStepPage_signInCheckFor, signInShowsNumberForm as oneStepPage_signInShowsNumberForm, signInShowsCloudButton as oneStepPage_signInShowsCloudButton, signInWaiting as oneStepPage_signInWaiting, lawOnlyCloudLookupUsesCloud as oneStepPage_lawOnlyCloudLookupUsesCloud, lawCheckOnlyWithTextCodes as oneStepPage_lawCheckOnlyWithTextCodes, signInAttemptAllowed as oneStepPage_signInAttemptAllowed, signInBusy as oneStepPage_signInBusy, signInCodeAccepted as oneStepPage_signInCodeAccepted, signInSpent as oneStepPage_signInSpent, signInStartError as oneStepPage_signInStartError, signInSettledError as oneStepPage_signInSettledError, signInMove as oneStepPage_signInMove, lawCodeNeedsFourToEightDigits as oneStepPage_lawCodeNeedsFourToEightDigits, lawInvalidNumberIsNeverSent as oneStepPage_lawInvalidNumberIsNeverSent, lawEveryStartAnswerSpendsTheCheck as oneStepPage_lawEveryStartAnswerSpendsTheCheck, lawShortCodeIsNeverSent as oneStepPage_lawShortCodeIsNeverSent, signInAgain as oneStepPage_signInAgain, lawSignInAgainKeepsTheMode as oneStepPage_lawSignInAgainKeepsTheMode, signInConsistent as oneStepPage_signInConsistent, lawEveryAllowedMoveStaysConsistent as oneStepPage_lawEveryAllowedMoveStaysConsistent, lawSignInAgainIsConsistent as oneStepPage_lawSignInAgainIsConsistent } from "./oneStepPage.ts";
import { type AppKey as brandIdentity_AppKey, type JoinMode as brandIdentity_JoinMode, type Accent as brandIdentity_Accent, type LogoMark as brandIdentity_LogoMark, type Brand as brandIdentity_Brand, type AccentTokens as brandIdentity_AccentTokens, type Surface as brandIdentity_Surface, type SharedPart as brandIdentity_SharedPart, type StateColor as brandIdentity_StateColor, type MarkFill as brandIdentity_MarkFill, type ColorScheme as brandIdentity_ColorScheme } from "./brandIdentity.ts";

/** Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens (spec/lanesPage.md) */
export type LanesScreen = "LanesOpening" | "LanesLoading" | "LanesSignIn" | "LanesChecking" | "LanesEdit" | "LanesNotMember" | "LanesHeld";
/** Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens (spec/lanesPage.md) */
export type LanesPending = "LanesIdle" | "LanesSaving";
/** Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens (spec/lanesPage.md) */
export type LanesError = "LanesNoError" | "LanesBlocked" | "LanesRequestFailed";
/** Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens (spec/lanesPage.md) */
export type LanesLoadResult = "LoadMember" | "LoadNotMember" | "LoadHeld" | "LoadSignedOut" | "LoadUnreadable";
/** Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens (spec/lanesPage.md) */
export type LanesSaveAnswer = "SaveOk" | "SavePartialBlocked" | "SaveNotAllowed" | "SaveReview" | "SaveNotMember" | "SaveSignedOut" | "SaveFailed" | "SaveUnreachable";
/** Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens (spec/lanesPage.md) */
export interface LanesPage { screen: LanesScreen; signIn: oneStepPage_StepSignIn; pending: LanesPending; error: LanesError; notice: oneStepPage_StepNotice; saved: boolean }

/** One variant per transition in the spec. */
export type Event =
  | { type: "openLanesPage" }
  | { type: "lanesLoaded"; loadResult: LanesLoadResult; cloudReturn: oneStepPage_CloudReturn }
  | { type: "moveLanesSignIn"; attempt: oneStepPage_SignInAttempt }
  | { type: "lanesSessionRead"; loadResult: LanesLoadResult }
  | { type: "editLanes" }
  | { type: "submitLanes" }
  | { type: "answerLanesSave"; saveAnswer: LanesSaveAnswer };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/lanesPage.md","transitions":{"openLanesPage":"Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens","lanesLoaded":"Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens","moveLanesSignIn":"Story: Manage my relationship lanes from a link / The sign-in step confirms the phone and reads the membership again","lanesSessionRead":"Story: Manage my relationship lanes from a link / The sign-in step confirms the phone and reads the membership again","editLanes":"Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision","submitLanes":"Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision","answerLanesSave":"Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision"},"guards":{"openLanesPage":"Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens","lanesLoaded":"Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens","moveLanesSignIn":"Story: Manage my relationship lanes from a link / The sign-in step confirms the phone and reads the membership again","lanesSessionRead":"Story: Manage my relationship lanes from a link / The sign-in step confirms the phone and reads the membership again","editLanes":"Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision","submitLanes":"Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision","answerLanesSave":"Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision"},"schemas":{"LanesScreen":"Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens","LanesPending":"Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens","LanesError":"Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens","LanesLoadResult":"Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens","LanesSaveAnswer":"Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens","LanesPage":"Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens"}};

/** Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens (spec/lanesPage.md) */
export const initial: LanesPage = { screen: "LanesOpening", signIn: oneStepPage_signInStart, pending: "LanesIdle", error: "LanesNoError", notice: "NoStepNotice", saved: false };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: LanesPage): boolean {
  return alwaysLanesSignInConsistent(current) && alwaysLanesSignInBusyOnlyOnSignIn(current) && alwaysSavingOnlyOnEdit(current) && alwaysSavedOnlyOnEdit(current);
}

/** Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens (spec/lanesPage.md) @throws {never} */
//@ pure
export function canOpenLanesPage(p: LanesPage): boolean {
  return p.screen === "LanesOpening";
}

/** Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens (spec/lanesPage.md) @throws {never} */
//@ pure
export function openLanesPage(p: LanesPage): LanesPage {
  //@ ensures (inv(p) && canOpenLanesPage(p)) ==> alwaysLanesSignInConsistent(\result)
  //@ ensures (inv(p) && canOpenLanesPage(p)) ==> alwaysLanesSignInBusyOnlyOnSignIn(\result)
  //@ ensures (inv(p) && canOpenLanesPage(p)) ==> alwaysSavingOnlyOnEdit(\result)
  //@ ensures (inv(p) && canOpenLanesPage(p)) ==> alwaysSavedOnlyOnEdit(\result)
  //@ ensures (inv(p) && canOpenLanesPage(p)) ==> stepOneLanesRequestAtATime(p, \result)
  //@ ensures (inv(p) && canOpenLanesPage(p)) ==> stepLanesSavedOnlyAfterAnswer(p, "openLanesPage", \result)
  return { ...p, screen: "LanesLoading" };
}

/** Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens (spec/lanesPage.md) @throws {never} */
//@ pure
export function lanesLoadedScreen(loadResult: LanesLoadResult): LanesScreen {
  return loadResult === "LoadMember" ? "LanesEdit" : (loadResult === "LoadNotMember" ? "LanesNotMember" : (loadResult === "LoadHeld" ? "LanesHeld" : "LanesSignIn"));
}

/** Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens (spec/lanesPage.md) @throws {never} */
//@ pure
export function lanesLoadSession(loadResult: LanesLoadResult): oneStepPage_StepSession {
  return loadResult === "LoadSignedOut" ? "SessionSignedOut" : (loadResult === "LoadUnreadable" ? "SessionUnreadable" : "SessionSignedIn");
}

/** Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens (spec/lanesPage.md) @throws {never} */
//@ pure
export function canLanesLoaded(p: LanesPage): boolean {
  return p.screen === "LanesLoading";
}

/** Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens (spec/lanesPage.md) @throws {never} */
//@ pure
export function lanesLoaded(p: LanesPage, loadResult: LanesLoadResult, cloudReturn: oneStepPage_CloudReturn): LanesPage {
  //@ ensures (inv(p) && canLanesLoaded(p)) ==> alwaysLanesSignInConsistent(\result)
  //@ ensures (inv(p) && canLanesLoaded(p)) ==> alwaysLanesSignInBusyOnlyOnSignIn(\result)
  //@ ensures (inv(p) && canLanesLoaded(p)) ==> alwaysSavingOnlyOnEdit(\result)
  //@ ensures (inv(p) && canLanesLoaded(p)) ==> alwaysSavedOnlyOnEdit(\result)
  //@ ensures (inv(p) && canLanesLoaded(p)) ==> stepOneLanesRequestAtATime(p, \result)
  //@ ensures (inv(p) && canLanesLoaded(p)) ==> stepLanesSavedOnlyAfterAnswer(p, "lanesLoaded", \result)
  return { ...p, screen: lanesLoadedScreen(loadResult), notice: oneStepPage_noticeOnOpen(lanesLoadSession(loadResult), cloudReturn), error: "LanesNoError", saved: false };
}

/** Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens (spec/lanesPage.md) @throws {never} */
//@ pure
export function lanesScreenWaiting(p: LanesPage): boolean {
  return p.screen === "LanesOpening" || p.screen === "LanesLoading" || p.screen === "LanesChecking";
}

/** Story: Manage my relationship lanes from a link / The sign-in step confirms the phone and reads the membership again (spec/lanesPage.md) @throws {never} */
//@ pure
export function canMoveLanesSignIn(p: LanesPage, attempt: oneStepPage_SignInAttempt): boolean {
  return oneStepPage_signInAttemptAllowed(p.signIn, attempt) && (attempt.kind === "AttemptReadMode" ? p.screen !== "LanesOpening" && p.screen !== "LanesLoading" : p.screen === "LanesSignIn");
}

/** Story: Manage my relationship lanes from a link / The sign-in step confirms the phone and reads the membership again (spec/lanesPage.md) @throws {never} */
//@ pure
export function moveLanesSignIn(p: LanesPage, attempt: oneStepPage_SignInAttempt): LanesPage {
  //@ ensures (inv(p) && canMoveLanesSignIn(p, attempt)) ==> alwaysLanesSignInConsistent(\result)
  //@ ensures (inv(p) && canMoveLanesSignIn(p, attempt)) ==> alwaysLanesSignInBusyOnlyOnSignIn(\result)
  //@ ensures (inv(p) && canMoveLanesSignIn(p, attempt)) ==> alwaysSavingOnlyOnEdit(\result)
  //@ ensures (inv(p) && canMoveLanesSignIn(p, attempt)) ==> alwaysSavedOnlyOnEdit(\result)
  //@ ensures (inv(p) && canMoveLanesSignIn(p, attempt)) ==> stepOneLanesRequestAtATime(p, \result)
  //@ ensures (inv(p) && canMoveLanesSignIn(p, attempt)) ==> stepLanesSavedOnlyAfterAnswer(p, "moveLanesSignIn", \result)
  const local_0: oneStepPage_StepSignIn = oneStepPage_signInMove(p.signIn, attempt);
  return { ...p, signIn: local_0, screen: attempt.kind === "AttemptAnswerVerify" && local_0.stage === "SignInVerified" ? "LanesChecking" : p.screen };
}

/** Story: Manage my relationship lanes from a link / The sign-in step confirms the phone and reads the membership again (spec/lanesPage.md) @throws {never} */
//@ pure
export function lanesSignInAgain(notice: oneStepPage_StepNotice, p: LanesPage): LanesPage {
  return { ...p, screen: "LanesSignIn", signIn: oneStepPage_signInAgain(p.signIn), pending: "LanesIdle", error: "LanesNoError", notice: notice, saved: false };
}

/** Story: Manage my relationship lanes from a link / The sign-in step confirms the phone and reads the membership again (spec/lanesPage.md) @throws {never} */
//@ pure
export function canLanesSessionRead(p: LanesPage): boolean {
  return p.screen === "LanesChecking";
}

/** Story: Manage my relationship lanes from a link / The sign-in step confirms the phone and reads the membership again (spec/lanesPage.md) @throws {never} */
//@ pure
export function lanesSessionRead(p: LanesPage, loadResult: LanesLoadResult): LanesPage {
  //@ ensures (inv(p) && canLanesSessionRead(p)) ==> alwaysLanesSignInConsistent(\result)
  //@ ensures (inv(p) && canLanesSessionRead(p)) ==> alwaysLanesSignInBusyOnlyOnSignIn(\result)
  //@ ensures (inv(p) && canLanesSessionRead(p)) ==> alwaysSavingOnlyOnEdit(\result)
  //@ ensures (inv(p) && canLanesSessionRead(p)) ==> alwaysSavedOnlyOnEdit(\result)
  //@ ensures (inv(p) && canLanesSessionRead(p)) ==> stepOneLanesRequestAtATime(p, \result)
  //@ ensures (inv(p) && canLanesSessionRead(p)) ==> stepLanesSavedOnlyAfterAnswer(p, "lanesSessionRead", \result)
  return loadResult === "LoadMember" || loadResult === "LoadNotMember" || loadResult === "LoadHeld" ? ({ ...p, screen: lanesLoadedScreen(loadResult), notice: "NoStepNotice", error: "LanesNoError", saved: false } as LanesPage) : lanesSignInAgain(oneStepPage_noticeForSession(lanesLoadSession(loadResult)), p);
}

/** Story: Manage my relationship lanes from a link / The sign-in step confirms the phone and reads the membership again (spec/lanesPage.md) @throws {never} */
//@ pure
export function alwaysLanesSignInConsistent(p: LanesPage): boolean {
  return oneStepPage_signInConsistent(p.signIn);
}

/** Story: Manage my relationship lanes from a link / The sign-in step confirms the phone and reads the membership again (spec/lanesPage.md) @throws {never} */
//@ pure
export function alwaysLanesSignInBusyOnlyOnSignIn(p: LanesPage): boolean {
  return !oneStepPage_signInBusy(p.signIn) || p.screen === "LanesSignIn";
}

/** Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision (spec/lanesPage.md) @throws {never} */
//@ pure
export function canEditLanes(p: LanesPage): boolean {
  return p.screen === "LanesEdit" && p.pending === "LanesIdle";
}

/** Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision (spec/lanesPage.md) @throws {never} */
//@ pure
export function editLanes(p: LanesPage): LanesPage {
  //@ ensures (inv(p) && canEditLanes(p)) ==> alwaysLanesSignInConsistent(\result)
  //@ ensures (inv(p) && canEditLanes(p)) ==> alwaysLanesSignInBusyOnlyOnSignIn(\result)
  //@ ensures (inv(p) && canEditLanes(p)) ==> alwaysSavingOnlyOnEdit(\result)
  //@ ensures (inv(p) && canEditLanes(p)) ==> alwaysSavedOnlyOnEdit(\result)
  //@ ensures (inv(p) && canEditLanes(p)) ==> stepOneLanesRequestAtATime(p, \result)
  //@ ensures (inv(p) && canEditLanes(p)) ==> stepLanesSavedOnlyAfterAnswer(p, "editLanes", \result)
  return { ...p, error: "LanesNoError", saved: false };
}

/** Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision (spec/lanesPage.md) @throws {never} */
//@ pure
export function canSubmitLanes(p: LanesPage): boolean {
  return p.screen === "LanesEdit" && p.pending === "LanesIdle";
}

/** Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision (spec/lanesPage.md) @throws {never} */
//@ pure
export function submitLanes(p: LanesPage): LanesPage {
  //@ ensures (inv(p) && canSubmitLanes(p)) ==> alwaysLanesSignInConsistent(\result)
  //@ ensures (inv(p) && canSubmitLanes(p)) ==> alwaysLanesSignInBusyOnlyOnSignIn(\result)
  //@ ensures (inv(p) && canSubmitLanes(p)) ==> alwaysSavingOnlyOnEdit(\result)
  //@ ensures (inv(p) && canSubmitLanes(p)) ==> alwaysSavedOnlyOnEdit(\result)
  //@ ensures (inv(p) && canSubmitLanes(p)) ==> stepOneLanesRequestAtATime(p, \result)
  //@ ensures (inv(p) && canSubmitLanes(p)) ==> stepLanesSavedOnlyAfterAnswer(p, "submitLanes", \result)
  return { ...p, pending: "LanesSaving", error: "LanesNoError", saved: false };
}

/** Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision (spec/lanesPage.md) @throws {never} */
//@ pure
export function canAnswerLanesSave(p: LanesPage): boolean {
  return p.pending === "LanesSaving";
}

/** Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision (spec/lanesPage.md) @throws {never} */
//@ pure
export function answerLanesSave(p: LanesPage, saveAnswer: LanesSaveAnswer): LanesPage {
  //@ ensures (inv(p) && canAnswerLanesSave(p)) ==> alwaysLanesSignInConsistent(\result)
  //@ ensures (inv(p) && canAnswerLanesSave(p)) ==> alwaysLanesSignInBusyOnlyOnSignIn(\result)
  //@ ensures (inv(p) && canAnswerLanesSave(p)) ==> alwaysSavingOnlyOnEdit(\result)
  //@ ensures (inv(p) && canAnswerLanesSave(p)) ==> alwaysSavedOnlyOnEdit(\result)
  //@ ensures (inv(p) && canAnswerLanesSave(p)) ==> stepOneLanesRequestAtATime(p, \result)
  //@ ensures (inv(p) && canAnswerLanesSave(p)) ==> stepLanesSavedOnlyAfterAnswer(p, "answerLanesSave", \result)
  const local_1: LanesPage = { ...p, pending: "LanesIdle" };
  return saveAnswer === "SaveOk" ? ({ ...local_1, error: "LanesNoError", notice: "NoStepNotice", saved: true } as LanesPage) : (saveAnswer === "SavePartialBlocked" ? ({ ...local_1, error: "LanesBlocked", notice: "NoStepNotice", saved: true } as LanesPage) : (saveAnswer === "SaveNotAllowed" ? ({ ...local_1, error: "LanesBlocked", notice: "NoStepNotice", saved: false } as LanesPage) : (saveAnswer === "SaveReview" ? ({ ...local_1, screen: "LanesHeld", error: "LanesNoError", notice: "NoStepNotice", saved: false } as LanesPage) : (saveAnswer === "SaveNotMember" ? ({ ...local_1, screen: "LanesNotMember", error: "LanesNoError", notice: "NoStepNotice", saved: false } as LanesPage) : (saveAnswer === "SaveSignedOut" ? lanesSignInAgain("StepSessionEnded", local_1) : (saveAnswer === "SaveFailed" ? ({ ...local_1, error: "LanesRequestFailed", notice: "NoStepNotice", saved: false } as LanesPage) : ({ ...local_1, notice: "StepUnreachable", saved: false } as LanesPage)))))));
}

/** Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision (spec/lanesPage.md) @throws {never} */
//@ pure
export function lanesBusy(p: LanesPage): boolean {
  return p.pending !== "LanesIdle";
}

/** Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision (spec/lanesPage.md) @throws {never} */
//@ pure
export function alwaysSavingOnlyOnEdit(p: LanesPage): boolean {
  return !(p.pending === "LanesSaving") || p.screen === "LanesEdit";
}

/** Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision (spec/lanesPage.md) @throws {never} */
//@ pure
export function alwaysSavedOnlyOnEdit(p: LanesPage): boolean {
  return !p.saved || p.screen === "LanesEdit";
}

/** Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision (spec/lanesPage.md) @throws {never} */
//@ pure
export function stepOneLanesRequestAtATime(before: LanesPage, after: LanesPage): boolean {
  return !(after.pending !== "LanesIdle" && after.pending !== before.pending) || before.pending === "LanesIdle";
}

/** Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision (spec/lanesPage.md) @throws {never} */
//@ pure
export function stepLanesSavedOnlyAfterAnswer(before: LanesPage, via: string, after: LanesPage): boolean {
  return !(after.saved && !before.saved) || (via === "answerLanesSave" && before.pending === "LanesSaving");
}

/** Story: Reach every outcome on the lanes page / A person can save lanes, see blocked domains, be held, sign in again or see each error (spec/lanesPage.md) @throws {never} */
//@ pure
export function sometimesLanesSaved(p: LanesPage): boolean {
  return p.screen === "LanesEdit" && p.saved && p.error === "LanesNoError";
}

/** Story: Reach every outcome on the lanes page / A person can save lanes, see blocked domains, be held, sign in again or see each error (spec/lanesPage.md) @throws {never} */
//@ pure
export function sometimesLanesPartialBlocked(p: LanesPage): boolean {
  return p.screen === "LanesEdit" && p.saved && p.error === "LanesBlocked";
}

/** Story: Reach every outcome on the lanes page / A person can save lanes, see blocked domains, be held, sign in again or see each error (spec/lanesPage.md) @throws {never} */
//@ pure
export function sometimesLanesNotAllowed(p: LanesPage): boolean {
  return p.screen === "LanesEdit" && !p.saved && p.error === "LanesBlocked";
}

/** Story: Reach every outcome on the lanes page / A person can save lanes, see blocked domains, be held, sign in again or see each error (spec/lanesPage.md) @throws {never} */
//@ pure
export function sometimesLanesNotMember(p: LanesPage): boolean {
  return p.screen === "LanesNotMember";
}

/** Story: Reach every outcome on the lanes page / A person can save lanes, see blocked domains, be held, sign in again or see each error (spec/lanesPage.md) @throws {never} */
//@ pure
export function sometimesLanesHeld(p: LanesPage): boolean {
  return p.screen === "LanesHeld";
}

/** Story: Reach every outcome on the lanes page / A person can save lanes, see blocked domains, be held, sign in again or see each error (spec/lanesPage.md) @throws {never} */
//@ pure
export function sometimesLanesSessionEnded(p: LanesPage): boolean {
  return p.screen === "LanesSignIn" && p.notice === "StepSessionEnded";
}

/** Story: Reach every outcome on the lanes page / A person can save lanes, see blocked domains, be held, sign in again or see each error (spec/lanesPage.md) @throws {never} */
//@ pure
export function sometimesLanesRequestFailed(p: LanesPage): boolean {
  return p.screen === "LanesEdit" && p.error === "LanesRequestFailed";
}

/** Story: Reach every outcome on the lanes page / A person can save lanes, see blocked domains, be held, sign in again or see each error (spec/lanesPage.md) @throws {never} */
//@ pure
export function sometimesLanesUnreachable(p: LanesPage): boolean {
  return p.notice === "StepUnreachable";
}

/** Story: Reach every outcome on the lanes page / A person can save lanes, see blocked domains, be held, sign in again or see each error (spec/lanesPage.md) @throws {never} */
//@ pure
export function sometimesLanesCloudRefused(p: LanesPage): boolean {
  return p.screen === "LanesSignIn" && p.notice === "StepSignInRefused";
}

/** Story: Reach every outcome on the lanes page / A person can save lanes, see blocked domains, be held, sign in again or see each error (spec/lanesPage.md) @throws {never} */
//@ pure
export function sometimesLanesCloudExpired(p: LanesPage): boolean {
  return p.screen === "LanesSignIn" && p.notice === "StepSignInExpired";
}

/** Story: Reach every outcome on the lanes page / A person can save lanes, see blocked domains, be held, sign in again or see each error (spec/lanesPage.md) @throws {never} */
//@ pure
export function sometimesLanesCloudUnavailable(p: LanesPage): boolean {
  return p.screen === "LanesSignIn" && p.notice === "StepSignInUnavailable";
}

/** Story: Reach every outcome on the lanes page / A person can save lanes, see blocked domains, be held, sign in again or see each error (spec/lanesPage.md) @throws {never} */
//@ pure
export function sometimesLanesLeftForCloud(p: LanesPage): boolean {
  return p.screen === "LanesSignIn" && p.signIn.stage === "SignInLeftForCloud";
}

function adapter_field_lanesPage(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: LanesPage, event: Event): boolean {
  if (event.type === "openLanesPage") return canOpenLanesPage(current);
  if (event.type === "lanesLoaded") return canLanesLoaded(current);
  if (event.type === "moveLanesSignIn") return canMoveLanesSignIn(current, event.attempt);
  if (event.type === "lanesSessionRead") return canLanesSessionRead(current);
  if (event.type === "editLanes") return canEditLanes(current);
  if (event.type === "submitLanes") return canSubmitLanes(current);
  if (event.type === "answerLanesSave") return canAnswerLanesSave(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: LanesPage, event: Event): LanesPage {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "openLanesPage") return canOpenLanesPage(current) ? openLanesPage(current) : current;
  if (event.type === "lanesLoaded") return canLanesLoaded(current) ? lanesLoaded(current, event.loadResult, event.cloudReturn) : current;
  if (event.type === "moveLanesSignIn") return canMoveLanesSignIn(current, event.attempt) ? moveLanesSignIn(current, event.attempt) : current;
  if (event.type === "lanesSessionRead") return canLanesSessionRead(current) ? lanesSessionRead(current, event.loadResult) : current;
  if (event.type === "editLanes") return canEditLanes(current) ? editLanes(current) : current;
  if (event.type === "submitLanes") return canSubmitLanes(current) ? submitLanes(current) : current;
  if (event.type === "answerLanesSave") return canAnswerLanesSave(current) ? answerLanesSave(current, event.saveAnswer) : current;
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
    if (type === "openLanesPage") return { type: "openLanesPage" };
    if (type === "lanesLoaded") { const r0 = Object.hasOwn(raw, "loadResult") ? raw["loadResult"] : undefined; const p0 = (r0 === "LoadMember" || r0 === "LoadNotMember" || r0 === "LoadHeld" || r0 === "LoadSignedOut" || r0 === "LoadUnreadable") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "cloudReturn") ? raw["cloudReturn"] : undefined; const p1 = (r1 === "CloudReturnNone" || r1 === "CloudReturnExpired" || r1 === "CloudReturnRefused" || r1 === "CloudReturnUnavailable") ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "lanesLoaded", loadResult: p0, cloudReturn: p1 }; }
    if (type === "moveLanesSignIn") { const r0 = Object.hasOwn(raw, "attempt") ? raw["attempt"] : undefined; const p0 = parse_oneStepPage_SignInAttempt(r0); if (p0 === undefined) return undefined; return { type: "moveLanesSignIn", attempt: p0 }; }
    if (type === "lanesSessionRead") { const r0 = Object.hasOwn(raw, "loadResult") ? raw["loadResult"] : undefined; const p0 = (r0 === "LoadMember" || r0 === "LoadNotMember" || r0 === "LoadHeld" || r0 === "LoadSignedOut" || r0 === "LoadUnreadable") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "lanesSessionRead", loadResult: p0 }; }
    if (type === "editLanes") return { type: "editLanes" };
    if (type === "submitLanes") return { type: "submitLanes" };
    if (type === "answerLanesSave") { const r0 = Object.hasOwn(raw, "saveAnswer") ? raw["saveAnswer"] : undefined; const p0 = (r0 === "SaveOk" || r0 === "SavePartialBlocked" || r0 === "SaveNotAllowed" || r0 === "SaveReview" || r0 === "SaveNotMember" || r0 === "SaveSignedOut" || r0 === "SaveFailed" || r0 === "SaveUnreachable") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "answerLanesSave", saveAnswer: p0 }; }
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
export function parseState(x: unknown): LanesPage | undefined {
  try {
    const parse_oneStepPage_StepSignIn = (v: unknown): oneStepPage_StepSignIn | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 7) return undefined; const f0_r0 = adapter_field_lanesPage(o0, "auth"); const f0_v0 = (f0_r0 === "SignInModePending" || f0_r0 === "SignInOtp" || f0_r0 === "SignInCloud") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_lanesPage(o0, "stage"); const f0_v1 = (f0_r1 === "SignInNumber" || f0_r1 === "SignInCode" || f0_r1 === "SignInVerified" || f0_r1 === "SignInLeftForCloud") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_lanesPage(o0, "pending"); const f0_v2 = (f0_r2 === "SignInIdle" || f0_r2 === "SignInStarting" || f0_r2 === "SignInVerifying" || f0_r2 === "SignInResending" || f0_r2 === "SignInOpeningCloud") ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_lanesPage(o0, "check"); const f0_v3 = (f0_r3 === "NoCheck" || f0_r3 === "CheckRunning" || f0_r3 === "CheckPassed" || f0_r3 === "CheckBroken") ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_lanesPage(o0, "checkOn"); const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_lanesPage(o0, "error"); const f0_v5 = (f0_r5 === "SignInNoError" || f0_r5 === "SignInInvalidPhone" || f0_r5 === "SignInCheckPending" || f0_r5 === "SignInCheckFailed" || f0_r5 === "SignInCheckRejected" || f0_r5 === "SignInCheckAgain" || f0_r5 === "SignInRateLimited" || f0_r5 === "SignInCodeFormat" || f0_r5 === "SignInWrongCode" || f0_r5 === "SignInNewCodeSent" || f0_r5 === "SignInCloudUnavailable" || f0_r5 === "SignInRequestFailed") ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = adapter_field_lanesPage(o0, "retryKnown"); const f0_v6 = typeof f0_r6 === "boolean" ? f0_r6 : undefined; if (f0_v6 === undefined) return undefined; return { auth: f0_v0, stage: f0_v1, pending: f0_v2, check: f0_v3, checkOn: f0_v4, error: f0_v5, retryKnown: f0_v6 }; };
    const parse_LanesPage = (v: unknown): LanesPage | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 6) return undefined; const f0_r0 = adapter_field_lanesPage(o0, "screen"); const f0_v0 = (f0_r0 === "LanesOpening" || f0_r0 === "LanesLoading" || f0_r0 === "LanesSignIn" || f0_r0 === "LanesChecking" || f0_r0 === "LanesEdit" || f0_r0 === "LanesNotMember" || f0_r0 === "LanesHeld") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_lanesPage(o0, "signIn"); const f0_v1 = parse_oneStepPage_StepSignIn(f0_r1); if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_lanesPage(o0, "pending"); const f0_v2 = (f0_r2 === "LanesIdle" || f0_r2 === "LanesSaving") ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_lanesPage(o0, "error"); const f0_v3 = (f0_r3 === "LanesNoError" || f0_r3 === "LanesBlocked" || f0_r3 === "LanesRequestFailed") ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_lanesPage(o0, "notice"); const f0_v4 = (f0_r4 === "NoStepNotice" || f0_r4 === "StepUnreachable" || f0_r4 === "StepSessionEnded" || f0_r4 === "StepSignInAgain" || f0_r4 === "StepSignInExpired" || f0_r4 === "StepSignInRefused" || f0_r4 === "StepSignInUnavailable") ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_lanesPage(o0, "saved"); const f0_v5 = typeof f0_r5 === "boolean" ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; return { screen: f0_v0, signIn: f0_v1, pending: f0_v2, error: f0_v3, notice: f0_v4, saved: f0_v5 }; };
    const parsed: LanesPage | undefined = parse_LanesPage(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): LanesPage {
  //@ ensures inv(\result)
  return initial;
}
