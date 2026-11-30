// GENERATED from spec/lanesPage.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type OneStepKind as oneStepPage_OneStepKind, type StepNotice as oneStepPage_StepNotice, type StepSession as oneStepPage_StepSession, type CloudReturn as oneStepPage_CloudReturn, type SignInAuth as oneStepPage_SignInAuth, type SignInStage as oneStepPage_SignInStage, type SignInPending as oneStepPage_SignInPending, type SignInCheck as oneStepPage_SignInCheck, type SignInError as oneStepPage_SignInError, type StepSignIn as oneStepPage_StepSignIn, type SignInLookup as oneStepPage_SignInLookup, type SignInAnswer as oneStepPage_SignInAnswer, type SignInAttemptKind as oneStepPage_SignInAttemptKind, type SignInAttempt as oneStepPage_SignInAttempt, oneStepIsPhoto as oneStepPage_oneStepIsPhoto, oneStepOnSite as oneStepPage_oneStepOnSite, lawPhotoUploadOnlyOnSlop as oneStepPage_lawPhotoUploadOnlyOnSlop, lawPhotoStepsOnlyOnSlop as oneStepPage_lawPhotoStepsOnlyOnSlop, lawHomeHelpOnlyOnHub as oneStepPage_lawHomeHelpOnlyOnHub, lawPhoneChangeOnEverySite as oneStepPage_lawPhoneChangeOnEverySite, lawLanesOnEverySite as oneStepPage_lawLanesOnEverySite, photoPagePurposeHeader as oneStepPage_photoPagePurposeHeader, photoPagePurpose as oneStepPage_photoPagePurpose, lawOnlyPhotoLinkPagesNameAPurpose as oneStepPage_lawOnlyPhotoLinkPagesNameAPurpose, oneStepNeedsSignIn as oneStepPage_oneStepNeedsSignIn, oneStepLinkInFragment as oneStepPage_oneStepLinkInFragment, oneStepLinkMayBeKept as oneStepPage_oneStepLinkMayBeKept, lawPhotoTokenIsNeverKept as oneStepPage_lawPhotoTokenIsNeverKept, lawKeptLinkIsInTheFragment as oneStepPage_lawKeptLinkIsInTheFragment, oneStepNoticeShown as oneStepPage_oneStepNoticeShown, noticeForSession as oneStepPage_noticeForSession, lawSignedInHasNoNotice as oneStepPage_lawSignedInHasNoNotice, noticeForCloudReturn as oneStepPage_noticeForCloudReturn, noticeOnOpen as oneStepPage_noticeOnOpen, lawEveryCloudErrorShowsANotice as oneStepPage_lawEveryCloudErrorShowsANotice, lawSessionHidesTheCloudError as oneStepPage_lawSessionHidesTheCloudError, retryMinutesShown as oneStepPage_retryMinutesShown, lawRetryIsAtLeastOneMinute as oneStepPage_lawRetryIsAtLeastOneMinute, lawRetryIsNeverShorterThanTheWait as oneStepPage_lawRetryIsNeverShorterThanTheWait, signInStart as oneStepPage_signInStart, signInAttemptNone as oneStepPage_signInAttemptNone, signInAuthFor as oneStepPage_signInAuthFor, signInCheckFor as oneStepPage_signInCheckFor, signInShowsNumberForm as oneStepPage_signInShowsNumberForm, signInShowsCloudButton as oneStepPage_signInShowsCloudButton, signInWaiting as oneStepPage_signInWaiting, lawOnlyCloudLookupUsesCloud as oneStepPage_lawOnlyCloudLookupUsesCloud, lawCheckOnlyWithTextCodes as oneStepPage_lawCheckOnlyWithTextCodes, signInAttemptAllowed as oneStepPage_signInAttemptAllowed, signInBusy as oneStepPage_signInBusy, signInCodeAccepted as oneStepPage_signInCodeAccepted, signInSpent as oneStepPage_signInSpent, signInStartError as oneStepPage_signInStartError, signInSettledError as oneStepPage_signInSettledError, signInMove as oneStepPage_signInMove, lawCodeNeedsFourToEightDigits as oneStepPage_lawCodeNeedsFourToEightDigits, lawInvalidNumberIsNeverSent as oneStepPage_lawInvalidNumberIsNeverSent, lawEveryStartAnswerSpendsTheCheck as oneStepPage_lawEveryStartAnswerSpendsTheCheck, lawShortCodeIsNeverSent as oneStepPage_lawShortCodeIsNeverSent, signInAgain as oneStepPage_signInAgain, lawSignInAgainKeepsTheMode as oneStepPage_lawSignInAgainKeepsTheMode, signInConsistent as oneStepPage_signInConsistent, lawEveryAllowedMoveStaysConsistent as oneStepPage_lawEveryAllowedMoveStaysConsistent, lawSignInAgainIsConsistent as oneStepPage_lawSignInAgainIsConsistent } from "./oneStepPage.ts";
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

/** Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens (spec/lanesPage.md) */
export const initial: LanesPage = { screen: "LanesOpening", signIn: oneStepPage_signInStart, pending: "LanesIdle", error: "LanesNoError", notice: "NoStepNotice", saved: false };

/** Every `always` rule at once. Holds initially and after every transition. */
//@ pure
export function inv(current: LanesPage): boolean {
  return alwaysLanesSignInConsistent(current) && alwaysLanesSignInBusyOnlyOnSignIn(current) && alwaysSavingOnlyOnEdit(current) && alwaysSavedOnlyOnEdit(current);
}

/** Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens (spec/lanesPage.md) */
//@ pure
export function canOpenLanesPage(p: LanesPage): boolean {
  return p.screen === "LanesOpening";
}

/** Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens (spec/lanesPage.md) */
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

/** Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens (spec/lanesPage.md) */
//@ pure
export function lanesLoadedScreen(loadResult: LanesLoadResult): LanesScreen {
  return loadResult === "LoadMember" ? "LanesEdit" : (loadResult === "LoadNotMember" ? "LanesNotMember" : (loadResult === "LoadHeld" ? "LanesHeld" : "LanesSignIn"));
}

/** Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens (spec/lanesPage.md) */
//@ pure
export function lanesLoadSession(loadResult: LanesLoadResult): oneStepPage_StepSession {
  return loadResult === "LoadSignedOut" ? "SessionSignedOut" : (loadResult === "LoadUnreadable" ? "SessionUnreadable" : "SessionSignedIn");
}

/** Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens (spec/lanesPage.md) */
//@ pure
export function canLanesLoaded(p: LanesPage): boolean {
  return p.screen === "LanesLoading";
}

/** Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens (spec/lanesPage.md) */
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

/** Story: Manage my relationship lanes from a link / The page reads the session and membership when it opens (spec/lanesPage.md) */
//@ pure
export function lanesScreenWaiting(p: LanesPage): boolean {
  return p.screen === "LanesOpening" || p.screen === "LanesLoading" || p.screen === "LanesChecking";
}

/** Story: Manage my relationship lanes from a link / The sign-in step confirms the phone and reads the membership again (spec/lanesPage.md) */
//@ pure
export function canMoveLanesSignIn(p: LanesPage, attempt: oneStepPage_SignInAttempt): boolean {
  return oneStepPage_signInAttemptAllowed(p.signIn, attempt) && (attempt.kind === "AttemptReadMode" ? p.screen !== "LanesOpening" && p.screen !== "LanesLoading" : p.screen === "LanesSignIn");
}

/** Story: Manage my relationship lanes from a link / The sign-in step confirms the phone and reads the membership again (spec/lanesPage.md) */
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

/** Story: Manage my relationship lanes from a link / The sign-in step confirms the phone and reads the membership again (spec/lanesPage.md) */
//@ pure
export function lanesSignInAgain(notice: oneStepPage_StepNotice, p: LanesPage): LanesPage {
  return { ...p, screen: "LanesSignIn", signIn: oneStepPage_signInAgain(p.signIn), pending: "LanesIdle", error: "LanesNoError", notice: notice, saved: false };
}

/** Story: Manage my relationship lanes from a link / The sign-in step confirms the phone and reads the membership again (spec/lanesPage.md) */
//@ pure
export function canLanesSessionRead(p: LanesPage): boolean {
  return p.screen === "LanesChecking";
}

/** Story: Manage my relationship lanes from a link / The sign-in step confirms the phone and reads the membership again (spec/lanesPage.md) */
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

/** Story: Manage my relationship lanes from a link / The sign-in step confirms the phone and reads the membership again (spec/lanesPage.md) */
//@ pure
export function alwaysLanesSignInConsistent(p: LanesPage): boolean {
  return oneStepPage_signInConsistent(p.signIn);
}

/** Story: Manage my relationship lanes from a link / The sign-in step confirms the phone and reads the membership again (spec/lanesPage.md) */
//@ pure
export function alwaysLanesSignInBusyOnlyOnSignIn(p: LanesPage): boolean {
  return !oneStepPage_signInBusy(p.signIn) || p.screen === "LanesSignIn";
}

/** Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision (spec/lanesPage.md) */
//@ pure
export function canEditLanes(p: LanesPage): boolean {
  return p.screen === "LanesEdit" && p.pending === "LanesIdle";
}

/** Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision (spec/lanesPage.md) */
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

/** Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision (spec/lanesPage.md) */
//@ pure
export function canSubmitLanes(p: LanesPage): boolean {
  return p.screen === "LanesEdit" && p.pending === "LanesIdle";
}

/** Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision (spec/lanesPage.md) */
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

/** Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision (spec/lanesPage.md) */
//@ pure
export function canAnswerLanesSave(p: LanesPage): boolean {
  return p.pending === "LanesSaving";
}

/** Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision (spec/lanesPage.md) */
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

/** Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision (spec/lanesPage.md) */
//@ pure
export function lanesBusy(p: LanesPage): boolean {
  return p.pending !== "LanesIdle";
}

/** Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision (spec/lanesPage.md) */
//@ pure
export function alwaysSavingOnlyOnEdit(p: LanesPage): boolean {
  return !(p.pending === "LanesSaving") || p.screen === "LanesEdit";
}

/** Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision (spec/lanesPage.md) */
//@ pure
export function alwaysSavedOnlyOnEdit(p: LanesPage): boolean {
  return !p.saved || p.screen === "LanesEdit";
}

/** Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision (spec/lanesPage.md) */
//@ pure
export function stepOneLanesRequestAtATime(before: LanesPage, after: LanesPage): boolean {
  return !(after.pending !== "LanesIdle" && after.pending !== before.pending) || before.pending === "LanesIdle";
}

/** Story: Manage my relationship lanes from a link / Saving lanes sends one request at a time and reflects the server decision (spec/lanesPage.md) */
//@ pure
export function stepLanesSavedOnlyAfterAnswer(before: LanesPage, via: string, after: LanesPage): boolean {
  return !(after.saved && !before.saved) || (via === "answerLanesSave" && before.pending === "LanesSaving");
}

/** Story: Reach every outcome on the lanes page / A person can save lanes, see blocked domains, be held, sign in again or see each error (spec/lanesPage.md) */
//@ pure
export function sometimesLanesSaved(p: LanesPage): boolean {
  return p.screen === "LanesEdit" && p.saved && p.error === "LanesNoError";
}

/** Story: Reach every outcome on the lanes page / A person can save lanes, see blocked domains, be held, sign in again or see each error (spec/lanesPage.md) */
//@ pure
export function sometimesLanesPartialBlocked(p: LanesPage): boolean {
  return p.screen === "LanesEdit" && p.saved && p.error === "LanesBlocked";
}

/** Story: Reach every outcome on the lanes page / A person can save lanes, see blocked domains, be held, sign in again or see each error (spec/lanesPage.md) */
//@ pure
export function sometimesLanesNotAllowed(p: LanesPage): boolean {
  return p.screen === "LanesEdit" && !p.saved && p.error === "LanesBlocked";
}

/** Story: Reach every outcome on the lanes page / A person can save lanes, see blocked domains, be held, sign in again or see each error (spec/lanesPage.md) */
//@ pure
export function sometimesLanesNotMember(p: LanesPage): boolean {
  return p.screen === "LanesNotMember";
}

/** Story: Reach every outcome on the lanes page / A person can save lanes, see blocked domains, be held, sign in again or see each error (spec/lanesPage.md) */
//@ pure
export function sometimesLanesHeld(p: LanesPage): boolean {
  return p.screen === "LanesHeld";
}

/** Story: Reach every outcome on the lanes page / A person can save lanes, see blocked domains, be held, sign in again or see each error (spec/lanesPage.md) */
//@ pure
export function sometimesLanesSessionEnded(p: LanesPage): boolean {
  return p.screen === "LanesSignIn" && p.notice === "StepSessionEnded";
}

/** Story: Reach every outcome on the lanes page / A person can save lanes, see blocked domains, be held, sign in again or see each error (spec/lanesPage.md) */
//@ pure
export function sometimesLanesRequestFailed(p: LanesPage): boolean {
  return p.screen === "LanesEdit" && p.error === "LanesRequestFailed";
}

/** Story: Reach every outcome on the lanes page / A person can save lanes, see blocked domains, be held, sign in again or see each error (spec/lanesPage.md) */
//@ pure
export function sometimesLanesUnreachable(p: LanesPage): boolean {
  return p.notice === "StepUnreachable";
}

/** Story: Reach every outcome on the lanes page / A person can save lanes, see blocked domains, be held, sign in again or see each error (spec/lanesPage.md) */
//@ pure
export function sometimesLanesCloudRefused(p: LanesPage): boolean {
  return p.screen === "LanesSignIn" && p.notice === "StepSignInRefused";
}

/** Story: Reach every outcome on the lanes page / A person can save lanes, see blocked domains, be held, sign in again or see each error (spec/lanesPage.md) */
//@ pure
export function sometimesLanesCloudExpired(p: LanesPage): boolean {
  return p.screen === "LanesSignIn" && p.notice === "StepSignInExpired";
}

/** Story: Reach every outcome on the lanes page / A person can save lanes, see blocked domains, be held, sign in again or see each error (spec/lanesPage.md) */
//@ pure
export function sometimesLanesCloudUnavailable(p: LanesPage): boolean {
  return p.screen === "LanesSignIn" && p.notice === "StepSignInUnavailable";
}

/** Story: Reach every outcome on the lanes page / A person can save lanes, see blocked domains, be held, sign in again or see each error (spec/lanesPage.md) */
//@ pure
export function sometimesLanesLeftForCloud(p: LanesPage): boolean {
  return p.screen === "LanesSignIn" && p.signIn.stage === "SignInLeftForCloud";
}

/** Do the rules allow this event in this state? */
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

/** Apply an event. An event the rules do not allow leaves the state unchanged. */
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
 * with exactly the fields the event has, so nothing the caller keeps can change it afterwards.
 */
//@ skip
export function parseEvent(x: unknown): Event | undefined {
  let raw: any;
  try {
    raw = JSON.parse(JSON.stringify(x));
  } catch {
    return undefined;
  }
  const is_oneStepPage_SignInAttempt = (v: any): boolean => typeof v === "object" && v !== null && !Array.isArray(v) && (v.kind === "AttemptReadMode" || v.kind === "AttemptSubmitNumber" || v.kind === "AttemptAnswerStart" || v.kind === "AttemptSubmitCode" || v.kind === "AttemptAnswerVerify" || v.kind === "AttemptResend" || v.kind === "AttemptAnswerResend" || v.kind === "AttemptChangeNumber" || v.kind === "AttemptContinueCloud" || v.kind === "AttemptAnswerCloud" || v.kind === "AttemptSettleCheck" || v.kind === "AttemptExpireCheck") && (v.lookup === "SignInLookupFailed" || v.lookup === "SignInLookupOtp" || v.lookup === "SignInLookupCloud") && typeof v.checkOn === "boolean" && typeof v.valid === "boolean" && Number.isSafeInteger(v.digits) && (v.answer === "SignInAnswerOk" || v.answer === "SignInAnswerRateLimited" || v.answer === "SignInAnswerCheckRejected" || v.answer === "SignInAnswerWrongCode" || v.answer === "SignInAnswerFailed") && typeof v.retryKnown === "boolean" && typeof v.passed === "boolean";
  if (typeof raw !== "object" || raw === null) return undefined;
  if (raw.type === "openLanesPage") return { type: "openLanesPage" };
  if (raw.type === "lanesLoaded" && (raw.loadResult === "LoadMember" || raw.loadResult === "LoadNotMember" || raw.loadResult === "LoadHeld" || raw.loadResult === "LoadSignedOut" || raw.loadResult === "LoadUnreadable") && (raw.cloudReturn === "CloudReturnNone" || raw.cloudReturn === "CloudReturnExpired" || raw.cloudReturn === "CloudReturnRefused" || raw.cloudReturn === "CloudReturnUnavailable")) return { type: "lanesLoaded", loadResult: raw.loadResult, cloudReturn: raw.cloudReturn };
  if (raw.type === "moveLanesSignIn" && is_oneStepPage_SignInAttempt(raw.attempt)) return { type: "moveLanesSignIn", attempt: ({ kind: raw.attempt.kind, lookup: raw.attempt.lookup, checkOn: raw.attempt.checkOn, valid: raw.attempt.valid, digits: raw.attempt.digits, answer: raw.attempt.answer, retryKnown: raw.attempt.retryKnown, passed: raw.attempt.passed }) };
  if (raw.type === "lanesSessionRead" && (raw.loadResult === "LoadMember" || raw.loadResult === "LoadNotMember" || raw.loadResult === "LoadHeld" || raw.loadResult === "LoadSignedOut" || raw.loadResult === "LoadUnreadable")) return { type: "lanesSessionRead", loadResult: raw.loadResult };
  if (raw.type === "editLanes") return { type: "editLanes" };
  if (raw.type === "submitLanes") return { type: "submitLanes" };
  if (raw.type === "answerLanesSave" && (raw.saveAnswer === "SaveOk" || raw.saveAnswer === "SavePartialBlocked" || raw.saveAnswer === "SaveNotAllowed" || raw.saveAnswer === "SaveReview" || raw.saveAnswer === "SaveNotMember" || raw.saveAnswer === "SaveSignedOut" || raw.saveAnswer === "SaveFailed" || raw.saveAnswer === "SaveUnreachable")) return { type: "answerLanesSave", saveAnswer: raw.saveAnswer };
  return undefined;
}

/**
 * Turn an untrusted value, such as a state loaded from storage, into a state, or undefined if it is not one. It must
 * have exactly the state's shape (no other fields, whole numbers that are safe integers, sets that hold nothing
 * twice, maps as records whose keys carry the "$" every key carries here) and satisfy every `always` rule. The
 * result is a fresh copy, so nothing the caller keeps can change it afterwards.
 */
//@ skip
export function parseState(x: unknown): LanesPage | undefined {
  let raw: any;
  try {
    raw = JSON.parse(JSON.stringify(x));
  } catch {
    return undefined;
  }
  if (!(typeof raw === "object" && raw !== null && !Array.isArray(raw) && (raw.screen === "LanesOpening" || raw.screen === "LanesLoading" || raw.screen === "LanesSignIn" || raw.screen === "LanesChecking" || raw.screen === "LanesEdit" || raw.screen === "LanesNotMember" || raw.screen === "LanesHeld") && typeof raw.signIn === "object" && raw.signIn !== null && !Array.isArray(raw.signIn) && (raw.signIn.auth === "SignInModePending" || raw.signIn.auth === "SignInOtp" || raw.signIn.auth === "SignInCloud") && (raw.signIn.stage === "SignInNumber" || raw.signIn.stage === "SignInCode" || raw.signIn.stage === "SignInVerified" || raw.signIn.stage === "SignInLeftForCloud") && (raw.signIn.pending === "SignInIdle" || raw.signIn.pending === "SignInStarting" || raw.signIn.pending === "SignInVerifying" || raw.signIn.pending === "SignInResending" || raw.signIn.pending === "SignInOpeningCloud") && (raw.signIn.check === "NoCheck" || raw.signIn.check === "CheckRunning" || raw.signIn.check === "CheckPassed" || raw.signIn.check === "CheckBroken") && typeof raw.signIn.checkOn === "boolean" && (raw.signIn.error === "SignInNoError" || raw.signIn.error === "SignInInvalidPhone" || raw.signIn.error === "SignInCheckPending" || raw.signIn.error === "SignInCheckFailed" || raw.signIn.error === "SignInCheckRejected" || raw.signIn.error === "SignInCheckAgain" || raw.signIn.error === "SignInRateLimited" || raw.signIn.error === "SignInCodeFormat" || raw.signIn.error === "SignInWrongCode" || raw.signIn.error === "SignInNewCodeSent" || raw.signIn.error === "SignInCloudUnavailable" || raw.signIn.error === "SignInRequestFailed") && typeof raw.signIn.retryKnown === "boolean" && Object.keys(raw.signIn).length === 7 && (raw.pending === "LanesIdle" || raw.pending === "LanesSaving") && (raw.error === "LanesNoError" || raw.error === "LanesBlocked" || raw.error === "LanesRequestFailed") && (raw.notice === "NoStepNotice" || raw.notice === "StepUnreachable" || raw.notice === "StepSessionEnded" || raw.notice === "StepSignInAgain" || raw.notice === "StepSignInExpired" || raw.notice === "StepSignInRefused" || raw.notice === "StepSignInUnavailable") && typeof raw.saved === "boolean" && Object.keys(raw).length === 6)) return undefined;
  const parsed: LanesPage = ({ screen: raw.screen, signIn: ({ auth: raw.signIn.auth, stage: raw.signIn.stage, pending: raw.signIn.pending, check: raw.signIn.check, checkOn: raw.signIn.checkOn, error: raw.signIn.error, retryKnown: raw.signIn.retryKnown }), pending: raw.pending, error: raw.error, notice: raw.notice, saved: raw.saved });
  return inv(parsed) ? parsed : undefined;
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): LanesPage {
  //@ ensures inv(\result)
  return initial;
}
