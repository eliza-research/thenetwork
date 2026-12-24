// GENERATED from spec/phonePage.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type OneStepKind as oneStepPage_OneStepKind, type StepNotice as oneStepPage_StepNotice, type StepSession as oneStepPage_StepSession, type CloudReturn as oneStepPage_CloudReturn, type SignInAuth as oneStepPage_SignInAuth, type SignInStage as oneStepPage_SignInStage, type SignInPending as oneStepPage_SignInPending, type SignInCheck as oneStepPage_SignInCheck, type SignInError as oneStepPage_SignInError, type StepSignIn as oneStepPage_StepSignIn, type SignInLookup as oneStepPage_SignInLookup, type SignInAnswer as oneStepPage_SignInAnswer, type SignInAttemptKind as oneStepPage_SignInAttemptKind, type SignInAttempt as oneStepPage_SignInAttempt, oneStepIsPhoto as oneStepPage_oneStepIsPhoto, oneStepOnSite as oneStepPage_oneStepOnSite, lawPhotoUploadOnlyOnLove as oneStepPage_lawPhotoUploadOnlyOnLove, lawPhotoStepsOnlyOnLove as oneStepPage_lawPhotoStepsOnlyOnLove, lawHomeHelpOnlyOnHub as oneStepPage_lawHomeHelpOnlyOnHub, lawPhoneChangeOnEverySite as oneStepPage_lawPhoneChangeOnEverySite, lawLanesOnEverySite as oneStepPage_lawLanesOnEverySite, lawConnectOnEverySite as oneStepPage_lawConnectOnEverySite, photoPagePurposeHeader as oneStepPage_photoPagePurposeHeader, photoPagePurpose as oneStepPage_photoPagePurpose, lawOnlyPhotoLinkPagesNameAPurpose as oneStepPage_lawOnlyPhotoLinkPagesNameAPurpose, oneStepNeedsSignIn as oneStepPage_oneStepNeedsSignIn, oneStepLinkInFragment as oneStepPage_oneStepLinkInFragment, oneStepLinkMayBeKept as oneStepPage_oneStepLinkMayBeKept, lawPhotoTokenIsNeverKept as oneStepPage_lawPhotoTokenIsNeverKept, lawKeptLinkIsInTheFragment as oneStepPage_lawKeptLinkIsInTheFragment, oneStepNoticeShown as oneStepPage_oneStepNoticeShown, noticeForSession as oneStepPage_noticeForSession, lawSignedInHasNoNotice as oneStepPage_lawSignedInHasNoNotice, noticeForCloudReturn as oneStepPage_noticeForCloudReturn, noticeOnOpen as oneStepPage_noticeOnOpen, lawEveryCloudErrorShowsANotice as oneStepPage_lawEveryCloudErrorShowsANotice, lawSessionHidesTheCloudError as oneStepPage_lawSessionHidesTheCloudError, retryMinutesShown as oneStepPage_retryMinutesShown, lawRetryIsAtLeastOneMinute as oneStepPage_lawRetryIsAtLeastOneMinute, lawRetryIsNeverShorterThanTheWait as oneStepPage_lawRetryIsNeverShorterThanTheWait, signInStart as oneStepPage_signInStart, signInAttemptNone as oneStepPage_signInAttemptNone, signInAuthFor as oneStepPage_signInAuthFor, signInCheckFor as oneStepPage_signInCheckFor, signInShowsNumberForm as oneStepPage_signInShowsNumberForm, signInShowsCloudButton as oneStepPage_signInShowsCloudButton, signInWaiting as oneStepPage_signInWaiting, lawOnlyCloudLookupUsesCloud as oneStepPage_lawOnlyCloudLookupUsesCloud, lawCheckOnlyWithTextCodes as oneStepPage_lawCheckOnlyWithTextCodes, signInAttemptAllowed as oneStepPage_signInAttemptAllowed, signInBusy as oneStepPage_signInBusy, signInCodeAccepted as oneStepPage_signInCodeAccepted, signInSpent as oneStepPage_signInSpent, signInStartError as oneStepPage_signInStartError, signInSettledError as oneStepPage_signInSettledError, signInMove as oneStepPage_signInMove, lawCodeNeedsFourToEightDigits as oneStepPage_lawCodeNeedsFourToEightDigits, lawInvalidNumberIsNeverSent as oneStepPage_lawInvalidNumberIsNeverSent, lawEveryStartAnswerSpendsTheCheck as oneStepPage_lawEveryStartAnswerSpendsTheCheck, lawShortCodeIsNeverSent as oneStepPage_lawShortCodeIsNeverSent, signInAgain as oneStepPage_signInAgain, lawSignInAgainKeepsTheMode as oneStepPage_lawSignInAgainKeepsTheMode, signInConsistent as oneStepPage_signInConsistent, lawEveryAllowedMoveStaysConsistent as oneStepPage_lawEveryAllowedMoveStaysConsistent, lawSignInAgainIsConsistent as oneStepPage_lawSignInAgainIsConsistent } from "./oneStepPage.ts";
import { type AppKey as brandIdentity_AppKey, type JoinMode as brandIdentity_JoinMode, type Accent as brandIdentity_Accent, type LogoMark as brandIdentity_LogoMark, type Brand as brandIdentity_Brand, type AccentTokens as brandIdentity_AccentTokens, type Surface as brandIdentity_Surface, type SharedPart as brandIdentity_SharedPart, type StateColor as brandIdentity_StateColor, type MarkFill as brandIdentity_MarkFill, type ColorScheme as brandIdentity_ColorScheme } from "./brandIdentity.ts";

/** Story: Change my number from the link in my conversation / The page reads the session when it opens (spec/phonePage.md) */
export type PhoneScreen = "PhoneOpening" | "PhoneLoading" | "PhoneSignIn" | "PhoneChecking" | "PhoneNewNumber" | "PhoneCode" | "PhoneDone" | "PhoneHeld";
/** Story: Change my number from the link in my conversation / The page reads the session when it opens (spec/phonePage.md) */
export type PhonePending = "PhoneIdle" | "PhoneStarting" | "PhoneConfirming" | "PhoneResending";
/** Story: Change my number from the link in my conversation / The page reads the session when it opens (spec/phonePage.md) */
export type PhoneError = "PhoneNoError" | "PhoneInvalidNumber" | "PhoneSameNumber" | "PhoneRateLimited" | "PhoneCodeFormat" | "PhoneWrongCode" | "PhoneStartAgain" | "PhoneNumberInUse" | "PhoneNewCodeSent" | "PhoneRequestFailed";
/** Story: Change my number from the link in my conversation / The page reads the session when it opens (spec/phonePage.md) */
export interface PhonePage { screen: PhoneScreen; signIn: oneStepPage_StepSignIn; pending: PhonePending; error: PhoneError; notice: oneStepPage_StepNotice; changeStarted: boolean; moved: boolean; doneSignedOut: boolean; retryKnown: boolean }
/** Story: Change my number from the link in my conversation / The new number goes to the server only when it is valid and the mode is known (spec/phonePage.md) */
export type PhoneStartAnswer = "PhoneStartSent" | "PhoneStartInvalidPhone" | "PhoneStartSameNumber" | "PhoneStartNoPerson" | "PhoneStartReauth" | "PhoneStartReview" | "PhoneStartRateLimited" | "PhoneStartSignedOut" | "PhoneStartFailed" | "PhoneStartUnreachable";
/** Story: Change my number from the link in my conversation / Only a well-formed change code goes to the server, and only a moved number shows the result (spec/phonePage.md) */
export type PhoneConfirmAnswer = "PhoneConfirmMoved" | "PhoneConfirmInvalidCode" | "PhoneConfirmNoPerson" | "PhoneConfirmReview" | "PhoneConfirmNoPending" | "PhoneConfirmNumberInUse" | "PhoneConfirmSignedOut" | "PhoneConfirmFailed" | "PhoneConfirmUnreachable";

/** One variant per transition in the spec. */
export type Event =
  | { type: "openPhonePage" }
  | { type: "phoneLoaded"; session: oneStepPage_StepSession; cloudReturn: oneStepPage_CloudReturn }
  | { type: "moveSignIn"; attempt: oneStepPage_SignInAttempt }
  | { type: "phoneSessionRead"; session: oneStepPage_StepSession }
  | { type: "submitNewNumber"; numberValid: boolean }
  | { type: "answerNumberStart"; startAnswer: PhoneStartAnswer; retryKnown: boolean }
  | { type: "submitChangeCode"; codeDigits: number }
  | { type: "answerNumberConfirm"; confirmAnswer: PhoneConfirmAnswer }
  | { type: "resendChangeCode" }
  | { type: "answerChangeResend"; startAnswer: PhoneStartAnswer; retryKnown: boolean }
  | { type: "changeNewNumber" };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/phonePage.md","transitions":{"openPhonePage":"Story: Change my number from the link in my conversation / The page reads the session when it opens","phoneLoaded":"Story: Change my number from the link in my conversation / The page reads the session when it opens","moveSignIn":"Story: Change my number from the link in my conversation / The sign-in step confirms the current number and then reads the session again","phoneSessionRead":"Story: Change my number from the link in my conversation / The sign-in step confirms the current number and then reads the session again","submitNewNumber":"Story: Change my number from the link in my conversation / The new number goes to the server only when it is valid and the mode is known","answerNumberStart":"Story: Change my number from the link in my conversation / The new number goes to the server only when it is valid and the mode is known","submitChangeCode":"Story: Change my number from the link in my conversation / Only a well-formed change code goes to the server, and only a moved number shows the result","answerNumberConfirm":"Story: Change my number from the link in my conversation / Only a well-formed change code goes to the server, and only a moved number shows the result","resendChangeCode":"Story: Change my number from the link in my conversation / The code step can send a new code or go back to the new number","answerChangeResend":"Story: Change my number from the link in my conversation / The code step can send a new code or go back to the new number","changeNewNumber":"Story: Change my number from the link in my conversation / The code step can send a new code or go back to the new number"},"guards":{"openPhonePage":"Story: Change my number from the link in my conversation / The page reads the session when it opens","phoneLoaded":"Story: Change my number from the link in my conversation / The page reads the session when it opens","moveSignIn":"Story: Change my number from the link in my conversation / The sign-in step confirms the current number and then reads the session again","phoneSessionRead":"Story: Change my number from the link in my conversation / The sign-in step confirms the current number and then reads the session again","submitNewNumber":"Story: Change my number from the link in my conversation / The new number goes to the server only when it is valid and the mode is known","answerNumberStart":"Story: Change my number from the link in my conversation / The new number goes to the server only when it is valid and the mode is known","submitChangeCode":"Story: Change my number from the link in my conversation / Only a well-formed change code goes to the server, and only a moved number shows the result","answerNumberConfirm":"Story: Change my number from the link in my conversation / Only a well-formed change code goes to the server, and only a moved number shows the result","resendChangeCode":"Story: Change my number from the link in my conversation / The code step can send a new code or go back to the new number","answerChangeResend":"Story: Change my number from the link in my conversation / The code step can send a new code or go back to the new number","changeNewNumber":"Story: Change my number from the link in my conversation / The code step can send a new code or go back to the new number"},"schemas":{"PhoneScreen":"Story: Change my number from the link in my conversation / The page reads the session when it opens","PhonePending":"Story: Change my number from the link in my conversation / The page reads the session when it opens","PhoneError":"Story: Change my number from the link in my conversation / The page reads the session when it opens","PhonePage":"Story: Change my number from the link in my conversation / The page reads the session when it opens","PhoneStartAnswer":"Story: Change my number from the link in my conversation / The new number goes to the server only when it is valid and the mode is known","PhoneConfirmAnswer":"Story: Change my number from the link in my conversation / Only a well-formed change code goes to the server, and only a moved number shows the result"}};

/** Story: Change my number from the link in my conversation / The page reads the session when it opens (spec/phonePage.md) */
export const initial: PhonePage = { screen: "PhoneOpening", signIn: oneStepPage_signInStart, pending: "PhoneIdle", error: "PhoneNoError", notice: "NoStepNotice", changeStarted: false, moved: false, doneSignedOut: false, retryKnown: false };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: PhonePage): boolean {
  return alwaysSignInConsistent(current) && alwaysSignInBusyOnlyOnSignIn(current) && alwaysWaitOnlyWithTooManyTries(current) && alwaysDoneOnlyAfterMove(current) && alwaysSignedOutDoneOnlyWithCloud(current) && alwaysChangeNeedsKnownMode(current) && alwaysCodeNeedsChange(current) && alwaysSignInAgainHasNoChange(current) && alwaysRequestBelongsToItsScreen(current);
}

/** Story: Change my number from the link in my conversation / The page reads the session when it opens (spec/phonePage.md) @throws {never} */
//@ pure
export function canOpenPhonePage(p: PhonePage): boolean {
  return p.screen === "PhoneOpening";
}

/** Story: Change my number from the link in my conversation / The page reads the session when it opens (spec/phonePage.md) @throws {never} */
//@ pure
export function openPhonePage(p: PhonePage): PhonePage {
  //@ ensures (inv(p) && canOpenPhonePage(p)) ==> alwaysSignInConsistent(\result)
  //@ ensures (inv(p) && canOpenPhonePage(p)) ==> alwaysSignInBusyOnlyOnSignIn(\result)
  //@ ensures (inv(p) && canOpenPhonePage(p)) ==> alwaysWaitOnlyWithTooManyTries(\result)
  //@ ensures (inv(p) && canOpenPhonePage(p)) ==> alwaysDoneOnlyAfterMove(\result)
  //@ ensures (inv(p) && canOpenPhonePage(p)) ==> alwaysSignedOutDoneOnlyWithCloud(\result)
  //@ ensures (inv(p) && canOpenPhonePage(p)) ==> alwaysChangeNeedsKnownMode(\result)
  //@ ensures (inv(p) && canOpenPhonePage(p)) ==> alwaysCodeNeedsChange(\result)
  //@ ensures (inv(p) && canOpenPhonePage(p)) ==> alwaysSignInAgainHasNoChange(\result)
  //@ ensures (inv(p) && canOpenPhonePage(p)) ==> alwaysRequestBelongsToItsScreen(\result)
  //@ ensures (inv(p) && canOpenPhonePage(p)) ==> stepMoveOnlyFromConfirm(p, "openPhonePage", \result)
  //@ ensures (inv(p) && canOpenPhonePage(p)) ==> stepOneRequestAtATime(p, \result)
  return { ...p, screen: "PhoneLoading" };
}

/** Story: Change my number from the link in my conversation / The page reads the session when it opens (spec/phonePage.md) @throws {never} */
//@ pure
export function canPhoneLoaded(p: PhonePage): boolean {
  return p.screen === "PhoneLoading";
}

/** Story: Change my number from the link in my conversation / The page reads the session when it opens (spec/phonePage.md) @throws {never} */
//@ pure
export function phoneLoaded(p: PhonePage, session: oneStepPage_StepSession, cloudReturn: oneStepPage_CloudReturn): PhonePage {
  //@ ensures (inv(p) && canPhoneLoaded(p)) ==> alwaysSignInConsistent(\result)
  //@ ensures (inv(p) && canPhoneLoaded(p)) ==> alwaysSignInBusyOnlyOnSignIn(\result)
  //@ ensures (inv(p) && canPhoneLoaded(p)) ==> alwaysWaitOnlyWithTooManyTries(\result)
  //@ ensures (inv(p) && canPhoneLoaded(p)) ==> alwaysDoneOnlyAfterMove(\result)
  //@ ensures (inv(p) && canPhoneLoaded(p)) ==> alwaysSignedOutDoneOnlyWithCloud(\result)
  //@ ensures (inv(p) && canPhoneLoaded(p)) ==> alwaysChangeNeedsKnownMode(\result)
  //@ ensures (inv(p) && canPhoneLoaded(p)) ==> alwaysCodeNeedsChange(\result)
  //@ ensures (inv(p) && canPhoneLoaded(p)) ==> alwaysSignInAgainHasNoChange(\result)
  //@ ensures (inv(p) && canPhoneLoaded(p)) ==> alwaysRequestBelongsToItsScreen(\result)
  //@ ensures (inv(p) && canPhoneLoaded(p)) ==> stepMoveOnlyFromConfirm(p, "phoneLoaded", \result)
  //@ ensures (inv(p) && canPhoneLoaded(p)) ==> stepOneRequestAtATime(p, \result)
  return { ...p, screen: session === "SessionSignedIn" ? "PhoneNewNumber" : "PhoneSignIn", notice: oneStepPage_noticeOnOpen(session, cloudReturn), changeStarted: false };
}

/** Story: Change my number from the link in my conversation / The page reads the session when it opens (spec/phonePage.md) @throws {never} */
//@ pure
export function phoneScreenWaiting(p: PhonePage): boolean {
  return p.screen === "PhoneOpening" || p.screen === "PhoneLoading" || p.screen === "PhoneChecking";
}

/** Story: Change my number from the link in my conversation / The sign-in step confirms the current number and then reads the session again (spec/phonePage.md) @throws {never} */
//@ pure
export function canMoveSignIn(p: PhonePage, attempt: oneStepPage_SignInAttempt): boolean {
  return oneStepPage_signInAttemptAllowed(p.signIn, attempt) && (attempt.kind === "AttemptReadMode" ? p.screen !== "PhoneOpening" && p.screen !== "PhoneLoading" : p.screen === "PhoneSignIn");
}

/** Story: Change my number from the link in my conversation / The sign-in step confirms the current number and then reads the session again (spec/phonePage.md) @throws {never} */
//@ pure
export function moveSignIn(p: PhonePage, attempt: oneStepPage_SignInAttempt): PhonePage {
  //@ ensures (inv(p) && canMoveSignIn(p, attempt)) ==> alwaysSignInConsistent(\result)
  //@ ensures (inv(p) && canMoveSignIn(p, attempt)) ==> alwaysSignInBusyOnlyOnSignIn(\result)
  //@ ensures (inv(p) && canMoveSignIn(p, attempt)) ==> alwaysWaitOnlyWithTooManyTries(\result)
  //@ ensures (inv(p) && canMoveSignIn(p, attempt)) ==> alwaysDoneOnlyAfterMove(\result)
  //@ ensures (inv(p) && canMoveSignIn(p, attempt)) ==> alwaysSignedOutDoneOnlyWithCloud(\result)
  //@ ensures (inv(p) && canMoveSignIn(p, attempt)) ==> alwaysChangeNeedsKnownMode(\result)
  //@ ensures (inv(p) && canMoveSignIn(p, attempt)) ==> alwaysCodeNeedsChange(\result)
  //@ ensures (inv(p) && canMoveSignIn(p, attempt)) ==> alwaysSignInAgainHasNoChange(\result)
  //@ ensures (inv(p) && canMoveSignIn(p, attempt)) ==> alwaysRequestBelongsToItsScreen(\result)
  //@ ensures (inv(p) && canMoveSignIn(p, attempt)) ==> stepMoveOnlyFromConfirm(p, "moveSignIn", \result)
  //@ ensures (inv(p) && canMoveSignIn(p, attempt)) ==> stepOneRequestAtATime(p, \result)
  const local_0: oneStepPage_StepSignIn = oneStepPage_signInMove(p.signIn, attempt);
  return { ...p, signIn: local_0, screen: attempt.kind === "AttemptAnswerVerify" && local_0.stage === "SignInVerified" ? "PhoneChecking" : p.screen };
}

/** Story: Change my number from the link in my conversation / The sign-in step confirms the current number and then reads the session again (spec/phonePage.md) @throws {never} */
//@ pure
export function phoneSignInAgain(notice: oneStepPage_StepNotice, p: PhonePage): PhonePage {
  return { ...p, screen: "PhoneSignIn", signIn: oneStepPage_signInAgain(p.signIn), pending: "PhoneIdle", error: "PhoneNoError", notice: notice, changeStarted: false, retryKnown: false };
}

/** Story: Change my number from the link in my conversation / The sign-in step confirms the current number and then reads the session again (spec/phonePage.md) @throws {never} */
//@ pure
export function canPhoneSessionRead(p: PhonePage): boolean {
  return p.screen === "PhoneChecking";
}

/** Story: Change my number from the link in my conversation / The sign-in step confirms the current number and then reads the session again (spec/phonePage.md) @throws {never} */
//@ pure
export function phoneSessionRead(p: PhonePage, session: oneStepPage_StepSession): PhonePage {
  //@ ensures (inv(p) && canPhoneSessionRead(p)) ==> alwaysSignInConsistent(\result)
  //@ ensures (inv(p) && canPhoneSessionRead(p)) ==> alwaysSignInBusyOnlyOnSignIn(\result)
  //@ ensures (inv(p) && canPhoneSessionRead(p)) ==> alwaysWaitOnlyWithTooManyTries(\result)
  //@ ensures (inv(p) && canPhoneSessionRead(p)) ==> alwaysDoneOnlyAfterMove(\result)
  //@ ensures (inv(p) && canPhoneSessionRead(p)) ==> alwaysSignedOutDoneOnlyWithCloud(\result)
  //@ ensures (inv(p) && canPhoneSessionRead(p)) ==> alwaysChangeNeedsKnownMode(\result)
  //@ ensures (inv(p) && canPhoneSessionRead(p)) ==> alwaysCodeNeedsChange(\result)
  //@ ensures (inv(p) && canPhoneSessionRead(p)) ==> alwaysSignInAgainHasNoChange(\result)
  //@ ensures (inv(p) && canPhoneSessionRead(p)) ==> alwaysRequestBelongsToItsScreen(\result)
  //@ ensures (inv(p) && canPhoneSessionRead(p)) ==> stepMoveOnlyFromConfirm(p, "phoneSessionRead", \result)
  //@ ensures (inv(p) && canPhoneSessionRead(p)) ==> stepOneRequestAtATime(p, \result)
  return session === "SessionSignedIn" ? ({ ...p, screen: "PhoneNewNumber", notice: "NoStepNotice", error: "PhoneNoError", retryKnown: false } as PhonePage) : phoneSignInAgain(oneStepPage_noticeForSession(session), p);
}

/** Story: Change my number from the link in my conversation / The sign-in step confirms the current number and then reads the session again (spec/phonePage.md) @throws {never} */
//@ pure
export function alwaysSignInConsistent(p: PhonePage): boolean {
  return oneStepPage_signInConsistent(p.signIn);
}

/** Story: Change my number from the link in my conversation / The sign-in step confirms the current number and then reads the session again (spec/phonePage.md) @throws {never} */
//@ pure
export function alwaysSignInBusyOnlyOnSignIn(p: PhonePage): boolean {
  return !oneStepPage_signInBusy(p.signIn) || p.screen === "PhoneSignIn";
}

/** Story: Change my number from the link in my conversation / The new number goes to the server only when it is valid and the mode is known (spec/phonePage.md) @throws {never} */
//@ pure
export function phoneNumberFormWaiting(p: PhonePage): boolean {
  return p.screen === "PhoneNewNumber" && p.signIn.auth === "SignInModePending";
}

/** Story: Change my number from the link in my conversation / The new number goes to the server only when it is valid and the mode is known (spec/phonePage.md) @throws {never} */
//@ pure
export function canSubmitNewNumber(p: PhonePage): boolean {
  return p.screen === "PhoneNewNumber" && p.pending === "PhoneIdle" && p.signIn.auth !== "SignInModePending";
}

/** Story: Change my number from the link in my conversation / The new number goes to the server only when it is valid and the mode is known (spec/phonePage.md) @throws {never} */
//@ pure
export function submitNewNumber(p: PhonePage, numberValid: boolean): PhonePage {
  //@ ensures (inv(p) && canSubmitNewNumber(p)) ==> alwaysSignInConsistent(\result)
  //@ ensures (inv(p) && canSubmitNewNumber(p)) ==> alwaysSignInBusyOnlyOnSignIn(\result)
  //@ ensures (inv(p) && canSubmitNewNumber(p)) ==> alwaysWaitOnlyWithTooManyTries(\result)
  //@ ensures (inv(p) && canSubmitNewNumber(p)) ==> alwaysDoneOnlyAfterMove(\result)
  //@ ensures (inv(p) && canSubmitNewNumber(p)) ==> alwaysSignedOutDoneOnlyWithCloud(\result)
  //@ ensures (inv(p) && canSubmitNewNumber(p)) ==> alwaysChangeNeedsKnownMode(\result)
  //@ ensures (inv(p) && canSubmitNewNumber(p)) ==> alwaysCodeNeedsChange(\result)
  //@ ensures (inv(p) && canSubmitNewNumber(p)) ==> alwaysSignInAgainHasNoChange(\result)
  //@ ensures (inv(p) && canSubmitNewNumber(p)) ==> alwaysRequestBelongsToItsScreen(\result)
  //@ ensures (inv(p) && canSubmitNewNumber(p)) ==> stepMoveOnlyFromConfirm(p, "submitNewNumber", \result)
  //@ ensures (inv(p) && canSubmitNewNumber(p)) ==> stepOneRequestAtATime(p, \result)
  return numberValid ? ({ ...p, pending: "PhoneStarting", error: "PhoneNoError", retryKnown: false } as PhonePage) : ({ ...p, error: "PhoneInvalidNumber", retryKnown: false } as PhonePage);
}

/** Story: Change my number from the link in my conversation / The new number goes to the server only when it is valid and the mode is known (spec/phonePage.md) @throws {never} */
//@ pure
export function phoneAfterStart(startAnswer: PhoneStartAnswer, retryKnown: boolean, resend: boolean, p: PhonePage): PhonePage {
  const local_1: PhonePage = { ...p, pending: "PhoneIdle", retryKnown: false };
  return startAnswer === "PhoneStartSent" ? (resend ? ({ ...local_1, error: "PhoneNewCodeSent", notice: "NoStepNotice" } as PhonePage) : ({ ...local_1, screen: "PhoneCode", error: "PhoneNoError", notice: "NoStepNotice", changeStarted: true } as PhonePage)) : (startAnswer === "PhoneStartInvalidPhone" ? ({ ...local_1, error: "PhoneInvalidNumber", notice: "NoStepNotice" } as PhonePage) : (startAnswer === "PhoneStartSameNumber" ? ({ ...local_1, error: "PhoneSameNumber", notice: "NoStepNotice" } as PhonePage) : (startAnswer === "PhoneStartRateLimited" ? ({ ...local_1, error: "PhoneRateLimited", notice: "NoStepNotice", retryKnown: retryKnown } as PhonePage) : (startAnswer === "PhoneStartFailed" ? ({ ...local_1, error: "PhoneRequestFailed", notice: "NoStepNotice" } as PhonePage) : (startAnswer === "PhoneStartReauth" ? phoneSignInAgain("StepSignInAgain", local_1) : (startAnswer === "PhoneStartNoPerson" || startAnswer === "PhoneStartSignedOut" ? phoneSignInAgain("StepSessionEnded", local_1) : (startAnswer === "PhoneStartReview" ? ({ ...local_1, screen: "PhoneHeld", error: "PhoneNoError", notice: "NoStepNotice", changeStarted: false } as PhonePage) : ({ ...local_1, notice: "StepUnreachable" } as PhonePage))))))));
}

/** Story: Change my number from the link in my conversation / The new number goes to the server only when it is valid and the mode is known (spec/phonePage.md) @throws {never} */
//@ pure
export function canAnswerNumberStart(p: PhonePage): boolean {
  return p.pending === "PhoneStarting";
}

/** Story: Change my number from the link in my conversation / The new number goes to the server only when it is valid and the mode is known (spec/phonePage.md) @throws {never} */
//@ pure
export function answerNumberStart(p: PhonePage, startAnswer: PhoneStartAnswer, retryKnown: boolean): PhonePage {
  //@ ensures (inv(p) && canAnswerNumberStart(p)) ==> alwaysSignInConsistent(\result)
  //@ ensures (inv(p) && canAnswerNumberStart(p)) ==> alwaysSignInBusyOnlyOnSignIn(\result)
  //@ ensures (inv(p) && canAnswerNumberStart(p)) ==> alwaysWaitOnlyWithTooManyTries(\result)
  //@ ensures (inv(p) && canAnswerNumberStart(p)) ==> alwaysDoneOnlyAfterMove(\result)
  //@ ensures (inv(p) && canAnswerNumberStart(p)) ==> alwaysSignedOutDoneOnlyWithCloud(\result)
  //@ ensures (inv(p) && canAnswerNumberStart(p)) ==> alwaysChangeNeedsKnownMode(\result)
  //@ ensures (inv(p) && canAnswerNumberStart(p)) ==> alwaysCodeNeedsChange(\result)
  //@ ensures (inv(p) && canAnswerNumberStart(p)) ==> alwaysSignInAgainHasNoChange(\result)
  //@ ensures (inv(p) && canAnswerNumberStart(p)) ==> alwaysRequestBelongsToItsScreen(\result)
  //@ ensures (inv(p) && canAnswerNumberStart(p)) ==> stepMoveOnlyFromConfirm(p, "answerNumberStart", \result)
  //@ ensures (inv(p) && canAnswerNumberStart(p)) ==> stepOneRequestAtATime(p, \result)
  return phoneAfterStart(startAnswer, retryKnown, false, p);
}

/** Story: Change my number from the link in my conversation / The new number goes to the server only when it is valid and the mode is known (spec/phonePage.md) @throws {never} */
//@ pure
export function lawWaitShowsOnlyWithTooManyTries(p: PhonePage, startAnswer: PhoneStartAnswer, retryKnown: boolean): boolean {
  //@ ensures \result === true
  return !answerNumberStart(p, startAnswer, retryKnown).retryKnown || (startAnswer === "PhoneStartRateLimited" && retryKnown);
}

/** Story: Change my number from the link in my conversation / The new number goes to the server only when it is valid and the mode is known (spec/phonePage.md) @throws {never} */
//@ pure
export function alwaysWaitOnlyWithTooManyTries(p: PhonePage): boolean {
  return !p.retryKnown || p.error === "PhoneRateLimited";
}

/** Story: Change my number from the link in my conversation / The new number goes to the server only when it is valid and the mode is known (spec/phonePage.md) @throws {never} */
//@ pure
export function lawReauthAsksForSignIn(p: PhonePage): boolean {
  //@ ensures \result === true
  const local_2: PhonePage = answerNumberStart(p, "PhoneStartReauth", false);
  return local_2.screen === "PhoneSignIn" && local_2.notice === "StepSignInAgain" && local_2.signIn.stage === "SignInNumber";
}

/** Story: Change my number from the link in my conversation / Only a well-formed change code goes to the server, and only a moved number shows the result (spec/phonePage.md) @throws {never} */
//@ pure
export function phoneChangeCodeAccepted(codeDigits: number): boolean {
  return codeDigits >= 4 && codeDigits <= 10;
}

/** Story: Change my number from the link in my conversation / Only a well-formed change code goes to the server, and only a moved number shows the result (spec/phonePage.md) @throws {never} */
//@ pure
export function canSubmitChangeCode(p: PhonePage): boolean {
  return p.screen === "PhoneCode" && p.pending === "PhoneIdle";
}

/** Story: Change my number from the link in my conversation / Only a well-formed change code goes to the server, and only a moved number shows the result (spec/phonePage.md) @throws {never} */
//@ pure
export function submitChangeCode(p: PhonePage, codeDigits: number): PhonePage {
  //@ ensures (inv(p) && canSubmitChangeCode(p)) ==> alwaysSignInConsistent(\result)
  //@ ensures (inv(p) && canSubmitChangeCode(p)) ==> alwaysSignInBusyOnlyOnSignIn(\result)
  //@ ensures (inv(p) && canSubmitChangeCode(p)) ==> alwaysWaitOnlyWithTooManyTries(\result)
  //@ ensures (inv(p) && canSubmitChangeCode(p)) ==> alwaysDoneOnlyAfterMove(\result)
  //@ ensures (inv(p) && canSubmitChangeCode(p)) ==> alwaysSignedOutDoneOnlyWithCloud(\result)
  //@ ensures (inv(p) && canSubmitChangeCode(p)) ==> alwaysChangeNeedsKnownMode(\result)
  //@ ensures (inv(p) && canSubmitChangeCode(p)) ==> alwaysCodeNeedsChange(\result)
  //@ ensures (inv(p) && canSubmitChangeCode(p)) ==> alwaysSignInAgainHasNoChange(\result)
  //@ ensures (inv(p) && canSubmitChangeCode(p)) ==> alwaysRequestBelongsToItsScreen(\result)
  //@ ensures (inv(p) && canSubmitChangeCode(p)) ==> stepMoveOnlyFromConfirm(p, "submitChangeCode", \result)
  //@ ensures (inv(p) && canSubmitChangeCode(p)) ==> stepOneRequestAtATime(p, \result)
  return phoneChangeCodeAccepted(codeDigits) ? ({ ...p, pending: "PhoneConfirming", error: "PhoneNoError", retryKnown: false } as PhonePage) : ({ ...p, error: "PhoneCodeFormat", retryKnown: false } as PhonePage);
}

/** Story: Change my number from the link in my conversation / Only a well-formed change code goes to the server, and only a moved number shows the result (spec/phonePage.md) @throws {never} */
//@ pure
export function canAnswerNumberConfirm(p: PhonePage): boolean {
  return p.pending === "PhoneConfirming";
}

/** Story: Change my number from the link in my conversation / Only a well-formed change code goes to the server, and only a moved number shows the result (spec/phonePage.md) @throws {never} */
//@ pure
export function answerNumberConfirm(p: PhonePage, confirmAnswer: PhoneConfirmAnswer): PhonePage {
  //@ ensures (inv(p) && canAnswerNumberConfirm(p)) ==> alwaysSignInConsistent(\result)
  //@ ensures (inv(p) && canAnswerNumberConfirm(p)) ==> alwaysSignInBusyOnlyOnSignIn(\result)
  //@ ensures (inv(p) && canAnswerNumberConfirm(p)) ==> alwaysWaitOnlyWithTooManyTries(\result)
  //@ ensures (inv(p) && canAnswerNumberConfirm(p)) ==> alwaysDoneOnlyAfterMove(\result)
  //@ ensures (inv(p) && canAnswerNumberConfirm(p)) ==> alwaysSignedOutDoneOnlyWithCloud(\result)
  //@ ensures (inv(p) && canAnswerNumberConfirm(p)) ==> alwaysChangeNeedsKnownMode(\result)
  //@ ensures (inv(p) && canAnswerNumberConfirm(p)) ==> alwaysCodeNeedsChange(\result)
  //@ ensures (inv(p) && canAnswerNumberConfirm(p)) ==> alwaysSignInAgainHasNoChange(\result)
  //@ ensures (inv(p) && canAnswerNumberConfirm(p)) ==> alwaysRequestBelongsToItsScreen(\result)
  //@ ensures (inv(p) && canAnswerNumberConfirm(p)) ==> stepMoveOnlyFromConfirm(p, "answerNumberConfirm", \result)
  //@ ensures (inv(p) && canAnswerNumberConfirm(p)) ==> stepOneRequestAtATime(p, \result)
  const local_3: PhonePage = { ...p, pending: "PhoneIdle", retryKnown: false };
  return confirmAnswer === "PhoneConfirmMoved" ? ({ ...local_3, screen: "PhoneDone", moved: true, doneSignedOut: p.signIn.auth === "SignInCloud", error: "PhoneNoError", notice: "NoStepNotice", changeStarted: false } as PhonePage) : (confirmAnswer === "PhoneConfirmInvalidCode" ? ({ ...local_3, error: "PhoneWrongCode", notice: "NoStepNotice" } as PhonePage) : (confirmAnswer === "PhoneConfirmNoPending" ? ({ ...local_3, screen: "PhoneNewNumber", error: "PhoneStartAgain", notice: "NoStepNotice", changeStarted: false } as PhonePage) : (confirmAnswer === "PhoneConfirmNumberInUse" ? ({ ...local_3, screen: "PhoneNewNumber", error: "PhoneNumberInUse", notice: "NoStepNotice", changeStarted: false } as PhonePage) : (confirmAnswer === "PhoneConfirmReview" ? ({ ...local_3, screen: "PhoneHeld", error: "PhoneNoError", notice: "NoStepNotice", changeStarted: false } as PhonePage) : (confirmAnswer === "PhoneConfirmNoPerson" || confirmAnswer === "PhoneConfirmSignedOut" ? phoneSignInAgain("StepSessionEnded", local_3) : (confirmAnswer === "PhoneConfirmFailed" ? ({ ...local_3, error: "PhoneRequestFailed", notice: "NoStepNotice" } as PhonePage) : ({ ...local_3, notice: "StepUnreachable" } as PhonePage)))))));
}

/** Story: Change my number from the link in my conversation / Only a well-formed change code goes to the server, and only a moved number shows the result (spec/phonePage.md) @throws {never} */
//@ pure
export function lawChangeCodeNeedsFourToTenDigits(p: PhonePage, codeDigits: number): boolean {
  //@ ensures \result === true
  return !(codeDigits < 4 || codeDigits > 10) || submitChangeCode(p, codeDigits).pending === p.pending;
}

/** Story: Change my number from the link in my conversation / Only a well-formed change code goes to the server, and only a moved number shows the result (spec/phonePage.md) @throws {never} */
//@ pure
export function alwaysDoneOnlyAfterMove(p: PhonePage): boolean {
  return (p.screen === "PhoneDone") === p.moved;
}

/** Story: Change my number from the link in my conversation / Only a well-formed change code goes to the server, and only a moved number shows the result (spec/phonePage.md) @throws {never} */
//@ pure
export function alwaysSignedOutDoneOnlyWithCloud(p: PhonePage): boolean {
  return !p.doneSignedOut || (p.screen === "PhoneDone" && p.signIn.auth === "SignInCloud");
}

/** Story: Change my number from the link in my conversation / Only a well-formed change code goes to the server, and only a moved number shows the result (spec/phonePage.md) @throws {never} */
//@ pure
export function alwaysChangeNeedsKnownMode(p: PhonePage): boolean {
  return !(p.pending !== "PhoneIdle" || p.screen === "PhoneCode" || p.screen === "PhoneDone") || p.signIn.auth !== "SignInModePending";
}

/** Story: Change my number from the link in my conversation / Only a well-formed change code goes to the server, and only a moved number shows the result (spec/phonePage.md) @throws {never} */
//@ pure
export function stepMoveOnlyFromConfirm(before: PhonePage, via: string, after: PhonePage): boolean {
  return !(after.moved && !before.moved) || (via === "answerNumberConfirm" && before.pending === "PhoneConfirming");
}

/** Story: Change my number from the link in my conversation / The code step can send a new code or go back to the new number (spec/phonePage.md) @throws {never} */
//@ pure
export function canResendChangeCode(p: PhonePage): boolean {
  return p.screen === "PhoneCode" && p.pending === "PhoneIdle";
}

/** Story: Change my number from the link in my conversation / The code step can send a new code or go back to the new number (spec/phonePage.md) @throws {never} */
//@ pure
export function resendChangeCode(p: PhonePage): PhonePage {
  //@ ensures (inv(p) && canResendChangeCode(p)) ==> alwaysSignInConsistent(\result)
  //@ ensures (inv(p) && canResendChangeCode(p)) ==> alwaysSignInBusyOnlyOnSignIn(\result)
  //@ ensures (inv(p) && canResendChangeCode(p)) ==> alwaysWaitOnlyWithTooManyTries(\result)
  //@ ensures (inv(p) && canResendChangeCode(p)) ==> alwaysDoneOnlyAfterMove(\result)
  //@ ensures (inv(p) && canResendChangeCode(p)) ==> alwaysSignedOutDoneOnlyWithCloud(\result)
  //@ ensures (inv(p) && canResendChangeCode(p)) ==> alwaysChangeNeedsKnownMode(\result)
  //@ ensures (inv(p) && canResendChangeCode(p)) ==> alwaysCodeNeedsChange(\result)
  //@ ensures (inv(p) && canResendChangeCode(p)) ==> alwaysSignInAgainHasNoChange(\result)
  //@ ensures (inv(p) && canResendChangeCode(p)) ==> alwaysRequestBelongsToItsScreen(\result)
  //@ ensures (inv(p) && canResendChangeCode(p)) ==> stepMoveOnlyFromConfirm(p, "resendChangeCode", \result)
  //@ ensures (inv(p) && canResendChangeCode(p)) ==> stepOneRequestAtATime(p, \result)
  return { ...p, pending: "PhoneResending", error: "PhoneNoError", retryKnown: false };
}

/** Story: Change my number from the link in my conversation / The code step can send a new code or go back to the new number (spec/phonePage.md) @throws {never} */
//@ pure
export function canAnswerChangeResend(p: PhonePage): boolean {
  return p.pending === "PhoneResending";
}

/** Story: Change my number from the link in my conversation / The code step can send a new code or go back to the new number (spec/phonePage.md) @throws {never} */
//@ pure
export function answerChangeResend(p: PhonePage, startAnswer: PhoneStartAnswer, retryKnown: boolean): PhonePage {
  //@ ensures (inv(p) && canAnswerChangeResend(p)) ==> alwaysSignInConsistent(\result)
  //@ ensures (inv(p) && canAnswerChangeResend(p)) ==> alwaysSignInBusyOnlyOnSignIn(\result)
  //@ ensures (inv(p) && canAnswerChangeResend(p)) ==> alwaysWaitOnlyWithTooManyTries(\result)
  //@ ensures (inv(p) && canAnswerChangeResend(p)) ==> alwaysDoneOnlyAfterMove(\result)
  //@ ensures (inv(p) && canAnswerChangeResend(p)) ==> alwaysSignedOutDoneOnlyWithCloud(\result)
  //@ ensures (inv(p) && canAnswerChangeResend(p)) ==> alwaysChangeNeedsKnownMode(\result)
  //@ ensures (inv(p) && canAnswerChangeResend(p)) ==> alwaysCodeNeedsChange(\result)
  //@ ensures (inv(p) && canAnswerChangeResend(p)) ==> alwaysSignInAgainHasNoChange(\result)
  //@ ensures (inv(p) && canAnswerChangeResend(p)) ==> alwaysRequestBelongsToItsScreen(\result)
  //@ ensures (inv(p) && canAnswerChangeResend(p)) ==> stepMoveOnlyFromConfirm(p, "answerChangeResend", \result)
  //@ ensures (inv(p) && canAnswerChangeResend(p)) ==> stepOneRequestAtATime(p, \result)
  return phoneAfterStart(startAnswer, retryKnown, true, p);
}

/** Story: Change my number from the link in my conversation / The code step can send a new code or go back to the new number (spec/phonePage.md) @throws {never} */
//@ pure
export function canChangeNewNumber(p: PhonePage): boolean {
  return p.screen === "PhoneCode" && p.pending === "PhoneIdle";
}

/** Story: Change my number from the link in my conversation / The code step can send a new code or go back to the new number (spec/phonePage.md) @throws {never} */
//@ pure
export function changeNewNumber(p: PhonePage): PhonePage {
  //@ ensures (inv(p) && canChangeNewNumber(p)) ==> alwaysSignInConsistent(\result)
  //@ ensures (inv(p) && canChangeNewNumber(p)) ==> alwaysSignInBusyOnlyOnSignIn(\result)
  //@ ensures (inv(p) && canChangeNewNumber(p)) ==> alwaysWaitOnlyWithTooManyTries(\result)
  //@ ensures (inv(p) && canChangeNewNumber(p)) ==> alwaysDoneOnlyAfterMove(\result)
  //@ ensures (inv(p) && canChangeNewNumber(p)) ==> alwaysSignedOutDoneOnlyWithCloud(\result)
  //@ ensures (inv(p) && canChangeNewNumber(p)) ==> alwaysChangeNeedsKnownMode(\result)
  //@ ensures (inv(p) && canChangeNewNumber(p)) ==> alwaysCodeNeedsChange(\result)
  //@ ensures (inv(p) && canChangeNewNumber(p)) ==> alwaysSignInAgainHasNoChange(\result)
  //@ ensures (inv(p) && canChangeNewNumber(p)) ==> alwaysRequestBelongsToItsScreen(\result)
  //@ ensures (inv(p) && canChangeNewNumber(p)) ==> stepMoveOnlyFromConfirm(p, "changeNewNumber", \result)
  //@ ensures (inv(p) && canChangeNewNumber(p)) ==> stepOneRequestAtATime(p, \result)
  return { ...p, screen: "PhoneNewNumber", error: "PhoneNoError", changeStarted: false, retryKnown: false };
}

/** Story: Change my number from the link in my conversation / The code step can send a new code or go back to the new number (spec/phonePage.md) @throws {never} */
//@ pure
export function alwaysCodeNeedsChange(p: PhonePage): boolean {
  return !(p.screen === "PhoneCode" || p.pending === "PhoneConfirming" || p.pending === "PhoneResending") || p.changeStarted;
}

/** Story: Sign in again when my sign-in is old / A sign-in that is too old starts the sign-in again on the same page (spec/phonePage.md) @throws {never} */
//@ pure
export function alwaysSignInAgainHasNoChange(p: PhonePage): boolean {
  return !(p.screen === "PhoneSignIn" || p.screen === "PhoneChecking") || (!p.changeStarted && p.pending === "PhoneIdle");
}

/** Story: Sign in again when my sign-in is old / A sign-in that is too old starts the sign-in again on the same page (spec/phonePage.md) @throws {never} */
//@ pure
export function lawSignInAgainKeepsMode(p: PhonePage): boolean {
  //@ ensures \result === true
  return answerNumberStart(p, "PhoneStartReauth", false).signIn.auth === p.signIn.auth;
}

/** Story: Send each request only once / A form that waits for an answer refuses a second submit (spec/phonePage.md) @throws {never} */
//@ pure
export function phoneBusy(p: PhonePage): boolean {
  return p.pending !== "PhoneIdle";
}

/** Story: Send each request only once / A form that waits for an answer refuses a second submit (spec/phonePage.md) @throws {never} */
//@ pure
export function stepOneRequestAtATime(before: PhonePage, after: PhonePage): boolean {
  return !(after.pending !== "PhoneIdle" && after.pending !== before.pending) || before.pending === "PhoneIdle";
}

/** Story: Send each request only once / A form that waits for an answer refuses a second submit (spec/phonePage.md) @throws {never} */
//@ pure
export function alwaysRequestBelongsToItsScreen(p: PhonePage): boolean {
  return (!(p.pending === "PhoneStarting") || p.screen === "PhoneNewNumber") && (!(p.pending === "PhoneConfirming" || p.pending === "PhoneResending") || p.screen === "PhoneCode");
}

/** Story: Reach every outcome / A person can change the number, be held, sign in again or see each error (spec/phonePage.md) @throws {never} */
//@ pure
export function sometimesMoved(p: PhonePage): boolean {
  return p.screen === "PhoneDone";
}

/** Story: Reach every outcome / A person can change the number, be held, sign in again or see each error (spec/phonePage.md) @throws {never} */
//@ pure
export function sometimesMovedOnCloud(p: PhonePage): boolean {
  return p.screen === "PhoneDone" && p.doneSignedOut;
}

/** Story: Reach every outcome / A person can change the number, be held, sign in again or see each error (spec/phonePage.md) @throws {never} */
//@ pure
export function sometimesMovedWithTextCodes(p: PhonePage): boolean {
  return p.screen === "PhoneDone" && !p.doneSignedOut;
}

/** Story: Reach every outcome / A person can change the number, be held, sign in again or see each error (spec/phonePage.md) @throws {never} */
//@ pure
export function sometimesHeld(p: PhonePage): boolean {
  return p.screen === "PhoneHeld";
}

/** Story: Reach every outcome / A person can change the number, be held, sign in again or see each error (spec/phonePage.md) @throws {never} */
//@ pure
export function sometimesSameNumber(p: PhonePage): boolean {
  return p.screen === "PhoneNewNumber" && p.error === "PhoneSameNumber";
}

/** Story: Reach every outcome / A person can change the number, be held, sign in again or see each error (spec/phonePage.md) @throws {never} */
//@ pure
export function sometimesInvalidNumber(p: PhonePage): boolean {
  return p.error === "PhoneInvalidNumber";
}

/** Story: Reach every outcome / A person can change the number, be held, sign in again or see each error (spec/phonePage.md) @throws {never} */
//@ pure
export function sometimesNumberInUse(p: PhonePage): boolean {
  return p.screen === "PhoneNewNumber" && p.error === "PhoneNumberInUse";
}

/** Story: Reach every outcome / A person can change the number, be held, sign in again or see each error (spec/phonePage.md) @throws {never} */
//@ pure
export function sometimesStartAgain(p: PhonePage): boolean {
  return p.screen === "PhoneNewNumber" && p.error === "PhoneStartAgain";
}

/** Story: Reach every outcome / A person can change the number, be held, sign in again or see each error (spec/phonePage.md) @throws {never} */
//@ pure
export function sometimesReauth(p: PhonePage): boolean {
  return p.screen === "PhoneSignIn" && p.notice === "StepSignInAgain";
}

/** Story: Reach every outcome / A person can change the number, be held, sign in again or see each error (spec/phonePage.md) @throws {never} */
//@ pure
export function sometimesSessionEnded(p: PhonePage): boolean {
  return p.screen === "PhoneSignIn" && p.notice === "StepSessionEnded";
}

/** Story: Reach every outcome / A person can change the number, be held, sign in again or see each error (spec/phonePage.md) @throws {never} */
//@ pure
export function sometimesRateLimited(p: PhonePage): boolean {
  return p.error === "PhoneRateLimited" && !p.retryKnown;
}

/** Story: Reach every outcome / A person can change the number, be held, sign in again or see each error (spec/phonePage.md) @throws {never} */
//@ pure
export function sometimesRateLimitedWithTime(p: PhonePage): boolean {
  return p.error === "PhoneRateLimited" && p.retryKnown;
}

/** Story: Reach every outcome / A person can change the number, be held, sign in again or see each error (spec/phonePage.md) @throws {never} */
//@ pure
export function sometimesCloudSignInRefused(p: PhonePage): boolean {
  return p.screen === "PhoneSignIn" && p.notice === "StepSignInRefused";
}

/** Story: Reach every outcome / A person can change the number, be held, sign in again or see each error (spec/phonePage.md) @throws {never} */
//@ pure
export function sometimesCloudSignInExpired(p: PhonePage): boolean {
  return p.screen === "PhoneSignIn" && p.notice === "StepSignInExpired";
}

/** Story: Reach every outcome / A person can change the number, be held, sign in again or see each error (spec/phonePage.md) @throws {never} */
//@ pure
export function sometimesCloudSignInUnavailable(p: PhonePage): boolean {
  return p.screen === "PhoneSignIn" && p.notice === "StepSignInUnavailable";
}

/** Story: Reach every outcome / A person can change the number, be held, sign in again or see each error (spec/phonePage.md) @throws {never} */
//@ pure
export function sometimesUnreachable(p: PhonePage): boolean {
  return p.notice === "StepUnreachable";
}

/** Story: Reach every outcome / A person can change the number, be held, sign in again or see each error (spec/phonePage.md) @throws {never} */
//@ pure
export function sometimesNewCodeSent(p: PhonePage): boolean {
  return p.screen === "PhoneCode" && p.error === "PhoneNewCodeSent";
}

/** Story: Reach every outcome / A person can change the number, be held, sign in again or see each error (spec/phonePage.md) @throws {never} */
//@ pure
export function sometimesWrongCode(p: PhonePage): boolean {
  return p.screen === "PhoneCode" && p.error === "PhoneWrongCode";
}

/** Story: Reach every outcome / A person can change the number, be held, sign in again or see each error (spec/phonePage.md) @throws {never} */
//@ pure
export function sometimesCodeFormat(p: PhonePage): boolean {
  return p.error === "PhoneCodeFormat";
}

/** Story: Reach every outcome / A person can change the number, be held, sign in again or see each error (spec/phonePage.md) @throws {never} */
//@ pure
export function sometimesRequestFailed(p: PhonePage): boolean {
  return p.error === "PhoneRequestFailed";
}

/** Story: Reach every outcome / A person can change the number, be held, sign in again or see each error (spec/phonePage.md) @throws {never} */
//@ pure
export function sometimesSignInRateLimitedWithTime(p: PhonePage): boolean {
  return p.screen === "PhoneSignIn" && p.signIn.error === "SignInRateLimited" && p.signIn.retryKnown;
}

/** Story: Reach every outcome / A person can change the number, be held, sign in again or see each error (spec/phonePage.md) @throws {never} */
//@ pure
export function sometimesLeftForCloud(p: PhonePage): boolean {
  return p.screen === "PhoneSignIn" && p.signIn.stage === "SignInLeftForCloud";
}

function adapter_field_phonePage(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: PhonePage, event: Event): boolean {
  if (event.type === "openPhonePage") return canOpenPhonePage(current);
  if (event.type === "phoneLoaded") return canPhoneLoaded(current);
  if (event.type === "moveSignIn") return canMoveSignIn(current, event.attempt);
  if (event.type === "phoneSessionRead") return canPhoneSessionRead(current);
  if (event.type === "submitNewNumber") return canSubmitNewNumber(current);
  if (event.type === "answerNumberStart") return canAnswerNumberStart(current);
  if (event.type === "submitChangeCode") return canSubmitChangeCode(current);
  if (event.type === "answerNumberConfirm") return canAnswerNumberConfirm(current);
  if (event.type === "resendChangeCode") return canResendChangeCode(current);
  if (event.type === "answerChangeResend") return canAnswerChangeResend(current);
  if (event.type === "changeNewNumber") return canChangeNewNumber(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: PhonePage, event: Event): PhonePage {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "openPhonePage") return canOpenPhonePage(current) ? openPhonePage(current) : current;
  if (event.type === "phoneLoaded") return canPhoneLoaded(current) ? phoneLoaded(current, event.session, event.cloudReturn) : current;
  if (event.type === "moveSignIn") return canMoveSignIn(current, event.attempt) ? moveSignIn(current, event.attempt) : current;
  if (event.type === "phoneSessionRead") return canPhoneSessionRead(current) ? phoneSessionRead(current, event.session) : current;
  if (event.type === "submitNewNumber") return canSubmitNewNumber(current) ? submitNewNumber(current, event.numberValid) : current;
  if (event.type === "answerNumberStart") return canAnswerNumberStart(current) ? answerNumberStart(current, event.startAnswer, event.retryKnown) : current;
  if (event.type === "submitChangeCode") return canSubmitChangeCode(current) ? submitChangeCode(current, event.codeDigits) : current;
  if (event.type === "answerNumberConfirm") return canAnswerNumberConfirm(current) ? answerNumberConfirm(current, event.confirmAnswer) : current;
  if (event.type === "resendChangeCode") return canResendChangeCode(current) ? resendChangeCode(current) : current;
  if (event.type === "answerChangeResend") return canAnswerChangeResend(current) ? answerChangeResend(current, event.startAnswer, event.retryKnown) : current;
  if (event.type === "changeNewNumber") return canChangeNewNumber(current) ? changeNewNumber(current) : current;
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
    if (type === "openPhonePage") return { type: "openPhonePage" };
    if (type === "phoneLoaded") { const r0 = Object.hasOwn(raw, "session") ? raw["session"] : undefined; const p0 = (r0 === "SessionSignedIn" || r0 === "SessionSignedOut" || r0 === "SessionUnreadable") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "cloudReturn") ? raw["cloudReturn"] : undefined; const p1 = (r1 === "CloudReturnNone" || r1 === "CloudReturnExpired" || r1 === "CloudReturnRefused" || r1 === "CloudReturnUnavailable") ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "phoneLoaded", session: p0, cloudReturn: p1 }; }
    if (type === "moveSignIn") { const r0 = Object.hasOwn(raw, "attempt") ? raw["attempt"] : undefined; const p0 = parse_oneStepPage_SignInAttempt(r0); if (p0 === undefined) return undefined; return { type: "moveSignIn", attempt: p0 }; }
    if (type === "phoneSessionRead") { const r0 = Object.hasOwn(raw, "session") ? raw["session"] : undefined; const p0 = (r0 === "SessionSignedIn" || r0 === "SessionSignedOut" || r0 === "SessionUnreadable") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "phoneSessionRead", session: p0 }; }
    if (type === "submitNewNumber") { const r0 = Object.hasOwn(raw, "numberValid") ? raw["numberValid"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "submitNewNumber", numberValid: p0 }; }
    if (type === "answerNumberStart") { const r0 = Object.hasOwn(raw, "startAnswer") ? raw["startAnswer"] : undefined; const p0 = (r0 === "PhoneStartSent" || r0 === "PhoneStartInvalidPhone" || r0 === "PhoneStartSameNumber" || r0 === "PhoneStartNoPerson" || r0 === "PhoneStartReauth" || r0 === "PhoneStartReview" || r0 === "PhoneStartRateLimited" || r0 === "PhoneStartSignedOut" || r0 === "PhoneStartFailed" || r0 === "PhoneStartUnreachable") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "retryKnown") ? raw["retryKnown"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "answerNumberStart", startAnswer: p0, retryKnown: p1 }; }
    if (type === "submitChangeCode") { const r0 = Object.hasOwn(raw, "codeDigits") ? raw["codeDigits"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; return { type: "submitChangeCode", codeDigits: p0 }; }
    if (type === "answerNumberConfirm") { const r0 = Object.hasOwn(raw, "confirmAnswer") ? raw["confirmAnswer"] : undefined; const p0 = (r0 === "PhoneConfirmMoved" || r0 === "PhoneConfirmInvalidCode" || r0 === "PhoneConfirmNoPerson" || r0 === "PhoneConfirmReview" || r0 === "PhoneConfirmNoPending" || r0 === "PhoneConfirmNumberInUse" || r0 === "PhoneConfirmSignedOut" || r0 === "PhoneConfirmFailed" || r0 === "PhoneConfirmUnreachable") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "answerNumberConfirm", confirmAnswer: p0 }; }
    if (type === "resendChangeCode") return { type: "resendChangeCode" };
    if (type === "answerChangeResend") { const r0 = Object.hasOwn(raw, "startAnswer") ? raw["startAnswer"] : undefined; const p0 = (r0 === "PhoneStartSent" || r0 === "PhoneStartInvalidPhone" || r0 === "PhoneStartSameNumber" || r0 === "PhoneStartNoPerson" || r0 === "PhoneStartReauth" || r0 === "PhoneStartReview" || r0 === "PhoneStartRateLimited" || r0 === "PhoneStartSignedOut" || r0 === "PhoneStartFailed" || r0 === "PhoneStartUnreachable") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "retryKnown") ? raw["retryKnown"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "answerChangeResend", startAnswer: p0, retryKnown: p1 }; }
    if (type === "changeNewNumber") return { type: "changeNewNumber" };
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
export function parseState(x: unknown): PhonePage | undefined {
  try {
    const parse_oneStepPage_StepSignIn = (v: unknown): oneStepPage_StepSignIn | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 7) return undefined; const f0_r0 = adapter_field_phonePage(o0, "auth"); const f0_v0 = (f0_r0 === "SignInModePending" || f0_r0 === "SignInOtp" || f0_r0 === "SignInCloud") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_phonePage(o0, "stage"); const f0_v1 = (f0_r1 === "SignInNumber" || f0_r1 === "SignInCode" || f0_r1 === "SignInVerified" || f0_r1 === "SignInLeftForCloud") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_phonePage(o0, "pending"); const f0_v2 = (f0_r2 === "SignInIdle" || f0_r2 === "SignInStarting" || f0_r2 === "SignInVerifying" || f0_r2 === "SignInResending" || f0_r2 === "SignInOpeningCloud") ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_phonePage(o0, "check"); const f0_v3 = (f0_r3 === "NoCheck" || f0_r3 === "CheckRunning" || f0_r3 === "CheckPassed" || f0_r3 === "CheckBroken") ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_phonePage(o0, "checkOn"); const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_phonePage(o0, "error"); const f0_v5 = (f0_r5 === "SignInNoError" || f0_r5 === "SignInInvalidPhone" || f0_r5 === "SignInCheckPending" || f0_r5 === "SignInCheckFailed" || f0_r5 === "SignInCheckRejected" || f0_r5 === "SignInCheckAgain" || f0_r5 === "SignInRateLimited" || f0_r5 === "SignInCodeFormat" || f0_r5 === "SignInWrongCode" || f0_r5 === "SignInNewCodeSent" || f0_r5 === "SignInCloudUnavailable" || f0_r5 === "SignInRequestFailed") ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = adapter_field_phonePage(o0, "retryKnown"); const f0_v6 = typeof f0_r6 === "boolean" ? f0_r6 : undefined; if (f0_v6 === undefined) return undefined; return { auth: f0_v0, stage: f0_v1, pending: f0_v2, check: f0_v3, checkOn: f0_v4, error: f0_v5, retryKnown: f0_v6 }; };
    const parse_PhonePage = (v: unknown): PhonePage | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 9) return undefined; const f0_r0 = adapter_field_phonePage(o0, "screen"); const f0_v0 = (f0_r0 === "PhoneOpening" || f0_r0 === "PhoneLoading" || f0_r0 === "PhoneSignIn" || f0_r0 === "PhoneChecking" || f0_r0 === "PhoneNewNumber" || f0_r0 === "PhoneCode" || f0_r0 === "PhoneDone" || f0_r0 === "PhoneHeld") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_phonePage(o0, "signIn"); const f0_v1 = parse_oneStepPage_StepSignIn(f0_r1); if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_phonePage(o0, "pending"); const f0_v2 = (f0_r2 === "PhoneIdle" || f0_r2 === "PhoneStarting" || f0_r2 === "PhoneConfirming" || f0_r2 === "PhoneResending") ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_phonePage(o0, "error"); const f0_v3 = (f0_r3 === "PhoneNoError" || f0_r3 === "PhoneInvalidNumber" || f0_r3 === "PhoneSameNumber" || f0_r3 === "PhoneRateLimited" || f0_r3 === "PhoneCodeFormat" || f0_r3 === "PhoneWrongCode" || f0_r3 === "PhoneStartAgain" || f0_r3 === "PhoneNumberInUse" || f0_r3 === "PhoneNewCodeSent" || f0_r3 === "PhoneRequestFailed") ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_phonePage(o0, "notice"); const f0_v4 = (f0_r4 === "NoStepNotice" || f0_r4 === "StepUnreachable" || f0_r4 === "StepSessionEnded" || f0_r4 === "StepSignInAgain" || f0_r4 === "StepSignInExpired" || f0_r4 === "StepSignInRefused" || f0_r4 === "StepSignInUnavailable") ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_phonePage(o0, "changeStarted"); const f0_v5 = typeof f0_r5 === "boolean" ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = adapter_field_phonePage(o0, "moved"); const f0_v6 = typeof f0_r6 === "boolean" ? f0_r6 : undefined; if (f0_v6 === undefined) return undefined; const f0_r7 = adapter_field_phonePage(o0, "doneSignedOut"); const f0_v7 = typeof f0_r7 === "boolean" ? f0_r7 : undefined; if (f0_v7 === undefined) return undefined; const f0_r8 = adapter_field_phonePage(o0, "retryKnown"); const f0_v8 = typeof f0_r8 === "boolean" ? f0_r8 : undefined; if (f0_v8 === undefined) return undefined; return { screen: f0_v0, signIn: f0_v1, pending: f0_v2, error: f0_v3, notice: f0_v4, changeStarted: f0_v5, moved: f0_v6, doneSignedOut: f0_v7, retryKnown: f0_v8 }; };
    const parsed: PhonePage | undefined = parse_PhonePage(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): PhonePage {
  //@ ensures inv(\result)
  return initial;
}
