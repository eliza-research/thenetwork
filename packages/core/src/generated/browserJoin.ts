// GENERATED from spec/browserJoin.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type AuthView as authorizationPages_AuthView, type Reply as authorizationPages_Reply, type FieldError as authorizationPages_FieldError, type SecurityCheck as authorizationPages_SecurityCheck, type AuthPage as authorizationPages_AuthPage, type Offers as authorizationPages_Offers, type ClientLabel as authorizationPages_ClientLabel, type ConsentParts as authorizationPages_ConsentParts, type ConsentPrimary as authorizationPages_ConsentPrimary, type SignupDraftBinding as authorizationPages_SignupDraftBinding, type SignupPrefillRequest as authorizationPages_SignupPrefillRequest, type CalendarDate as authorizationPages_CalendarDate, type Scope as authorizationPages_Scope, type PageChrome as authorizationPages_PageChrome, initial as authorizationPages_initial, viewFor as authorizationPages_viewFor, errorFor as authorizationPages_errorFor, checkFor as authorizationPages_checkFor, isConsentView as authorizationPages_isConsentView, isMessageView as authorizationPages_isMessageView, isFinal as authorizationPages_isFinal, rendersPage as authorizationPages_rendersPage, showsPhoneField as authorizationPages_showsPhoneField, showsCodeField as authorizationPages_showsCodeField, noOffers as authorizationPages_noOffers, offersFor as authorizationPages_offersFor, showReply as authorizationPages_showReply, isOpenReply as authorizationPages_isOpenReply, canOpenPage as authorizationPages_canOpenPage, openPage as authorizationPages_openPage, isCloudReturnReply as authorizationPages_isCloudReturnReply, canReturnFromCloud as authorizationPages_canReturnFromCloud, returnFromCloud as authorizationPages_returnFromCloud, canRetryConnection as authorizationPages_canRetryConnection, retryConnection as authorizationPages_retryConnection, storedStepView as authorizationPages_storedStepView, lawStoredStepShowsAFormPageOrExpires as authorizationPages_lawStoredStepShowsAFormPageOrExpires, lawUnknownStepShowsNoForm as authorizationPages_lawUnknownStepShowsNoForm, canSolveCheck as authorizationPages_canSolveCheck, solveCheck as authorizationPages_solveCheck, canExpireCheck as authorizationPages_canExpireCheck, expireCheck as authorizationPages_expireCheck, alwaysSecurityCheckOnlyOnPhonePage as authorizationPages_alwaysSecurityCheckOnlyOnPhonePage, codeSendFailureReply as authorizationPages_codeSendFailureReply, isPhoneFieldReply as authorizationPages_isPhoneFieldReply, lawCodeSendFailureStaysOnThePhonePage as authorizationPages_lawCodeSendFailureStaysOnThePhonePage, lawPhoneFieldReplyShowsThePhonePage as authorizationPages_lawPhoneFieldReplyShowsThePhonePage, isPhoneReply as authorizationPages_isPhoneReply, canSubmitPhone as authorizationPages_canSubmitPhone, submitPhone as authorizationPages_submitPhone, stepPhoneSubmitNeedsSolvedCheck as authorizationPages_stepPhoneSubmitNeedsSolvedCheck, alwaysFieldErrorStaysOnItsPage as authorizationPages_alwaysFieldErrorStaysOnItsPage, isCodeReply as authorizationPages_isCodeReply, canSubmitCode as authorizationPages_canSubmitCode, submitCode as authorizationPages_submitCode, isCodeResendReply as authorizationPages_isCodeResendReply, canResendCode as authorizationPages_canResendCode, resendCode as authorizationPages_resendCode, isChangePhoneReply as authorizationPages_isChangePhoneReply, canChangePhone as authorizationPages_canChangePhone, changePhone as authorizationPages_changePhone, alwaysCodePageFollowsSentCode as authorizationPages_alwaysCodePageFollowsSentCode, stepCodePageOnlyAfterPhoneSubmit as authorizationPages_stepCodePageOnlyAfterPhoneSubmit, consentParts as authorizationPages_consentParts, lawConsentNamesClientAndScopes as authorizationPages_lawConsentNamesClientAndScopes, lawOnlyConsentPagesNameAClient as authorizationPages_lawOnlyConsentPagesNameAClient, offersSignupConfirmation as authorizationPages_offersSignupConfirmation, showsSignupConfirmation as authorizationPages_showsSignupConfirmation, lawConsentRetryHasNoSignup as authorizationPages_lawConsentRetryHasNoSignup, lawSignupNoticeRequiresSave as authorizationPages_lawSignupNoticeRequiresSave, isSignupOpenReply as authorizationPages_isSignupOpenReply, isSignupReply as authorizationPages_isSignupReply, isLeaveSignupReply as authorizationPages_isLeaveSignupReply, canOpenSignup as authorizationPages_canOpenSignup, openSignup as authorizationPages_openSignup, canSubmitSignup as authorizationPages_canSubmitSignup, submitSignup as authorizationPages_submitSignup, canLeaveSignup as authorizationPages_canLeaveSignup, leaveSignup as authorizationPages_leaveSignup, alwaysSignupFollowsConsent as authorizationPages_alwaysSignupFollowsConsent, lawSignupPageShowsNoCredentialField as authorizationPages_lawSignupPageShowsNoCredentialField, stepSignupNeverApproves as authorizationPages_stepSignupNeverApproves, sometimesSignupShown as authorizationPages_sometimesSignupShown, sometimesSignupUnavailable as authorizationPages_sometimesSignupUnavailable, consentPrimaryAction as authorizationPages_consentPrimaryAction, lawNewPersonSeesFinishSignupFirst as authorizationPages_lawNewPersonSeesFinishSignupFirst, lawMemberConsentKeepsAllowFirst as authorizationPages_lawMemberConsentKeepsAllowFirst, lawRetryConsentKeepsTryAgainFirst as authorizationPages_lawRetryConsentKeepsTryAgainFirst, lawOnlyConsentPagesHaveAPrimaryAction as authorizationPages_lawOnlyConsentPagesHaveAPrimaryAction, signupPrefillAllowed as authorizationPages_signupPrefillAllowed, useSignupPrefill as authorizationPages_useSignupPrefill, signupConsentStartsTicked as authorizationPages_signupConsentStartsTicked, signupDraftNoteShown as authorizationPages_signupDraftNoteShown, lawPrefillOnlyForItsClientAppAndPhone as authorizationPages_lawPrefillOnlyForItsClientAppAndPhone, lawPrefillAtMostOnce as authorizationPages_lawPrefillAtMostOnce, lawExpiredPrefillIsEmpty as authorizationPages_lawExpiredPrefillIsEmpty, lawAgeGuardRefusesPrefill as authorizationPages_lawAgeGuardRefusesPrefill, lawConsentNeverPreTicked as authorizationPages_lawConsentNeverPreTicked, lawRefusedSignupShowsNoDraftNote as authorizationPages_lawRefusedSignupShowsNoDraftNote, isLeapYear as authorizationPages_isLeapYear, daysInMonth as authorizationPages_daysInMonth, calendarDateExists as authorizationPages_calendarDateExists, dateBefore as authorizationPages_dateBefore, birthdayNotYetThisYear as authorizationPages_birthdayNotYetThisYear, ageOnDate as authorizationPages_ageOnDate, birthdateAccepted as authorizationPages_birthdateAccepted, signupClockDay as authorizationPages_signupClockDay, calendarDateOfDay as authorizationPages_calendarDateOfDay, signupAdultDate as authorizationPages_signupAdultDate, lawAdultSignupDateCountsEighteen as authorizationPages_lawAdultSignupDateCountsEighteen, lawBirthdayNotYetGivesOneYearLess as authorizationPages_lawBirthdayNotYetGivesOneYearLess, lawBirthdayReachedGivesFullYears as authorizationPages_lawBirthdayReachedGivesFullYears, lawFutureBirthdateRefused as authorizationPages_lawFutureBirthdateRefused, lawImpossibleBirthdateRefused as authorizationPages_lawImpossibleBirthdateRefused, lawAcceptedAgeIsBetweenZeroAnd120 as authorizationPages_lawAcceptedAgeIsBetweenZeroAnd120, lawLeapDayOnlyInLeapYears as authorizationPages_lawLeapDayOnlyInLeapYears, lawLeapDayBirthdayCountsFromMarchFirst as authorizationPages_lawLeapDayBirthdayCountsFromMarchFirst, defaultScopes as authorizationPages_defaultScopes, scopes as authorizationPages_scopes, scopeName as authorizationPages_scopeName, scopeText as authorizationPages_scopeText, lawScopeTextIsNotTheScopeName as authorizationPages_lawScopeTextIsNotTheScopeName, lawPhotosScopeIsNeverDefault as authorizationPages_lawPhotosScopeIsNeverDefault, scopeOfferedOn as authorizationPages_scopeOfferedOn, lawPhotosScopeOnlyOnLove as authorizationPages_lawPhotosScopeOnlyOnLove, lawLoveOffersEveryScope as authorizationPages_lawLoveOffersEveryScope, lawDefaultScopesOfferedEverywhere as authorizationPages_lawDefaultScopesOfferedEverywhere, isApproveReply as authorizationPages_isApproveReply, canApprove as authorizationPages_canApprove, approve as authorizationPages_approve, alwaysConsentPageIsRecorded as authorizationPages_alwaysConsentPageIsRecorded, alwaysApprovalFollowsConsent as authorizationPages_alwaysApprovalFollowsConsent, stepApprovalOnlyByAllow as authorizationPages_stepApprovalOnlyByAllow, stepConsentNeedsKnownPerson as authorizationPages_stepConsentNeedsKnownPerson, isCancelReply as authorizationPages_isCancelReply, canCancelRequest as authorizationPages_canCancelRequest, cancelRequest as authorizationPages_cancelRequest, lawMessagePagesShowNoCredentialField as authorizationPages_lawMessagePagesShowNoCredentialField, stepFinalViewsStay as authorizationPages_stepFinalViewsStay, chromeFor as authorizationPages_chromeFor, lawEveryPageShowsBrandAndLegalLinks as authorizationPages_lawEveryPageShowsBrandAndLegalLinks, sometimesApproved as authorizationPages_sometimesApproved, sometimesDeclined as authorizationPages_sometimesDeclined, sometimesConsentRetry as authorizationPages_sometimesConsentRetry, sometimesCloudSignIn as authorizationPages_sometimesCloudSignIn, sometimesCodeRejected as authorizationPages_sometimesCodeRejected, sometimesCodeResent as authorizationPages_sometimesCodeResent, sometimesCodeResendRateLimited as authorizationPages_sometimesCodeResendRateLimited, sometimesCodeResendFailed as authorizationPages_sometimesCodeResendFailed, sometimesChangedPhone as authorizationPages_sometimesChangedPhone, sometimesCheckRejected as authorizationPages_sometimesCheckRejected, sometimesCheckExpired as authorizationPages_sometimesCheckExpired, sometimesTooManyCodes as authorizationPages_sometimesTooManyCodes, sometimesPhoneRejected as authorizationPages_sometimesPhoneRejected, sometimesSendFailed as authorizationPages_sometimesSendFailed, sometimesConsentAfterCode as authorizationPages_sometimesConsentAfterCode, sometimesLinkInvalid as authorizationPages_sometimesLinkInvalid, sometimesTooManyTries as authorizationPages_sometimesTooManyTries, sometimesNotAvailable as authorizationPages_sometimesNotAvailable, sometimesPageExpired as authorizationPages_sometimesPageExpired, sometimesAlreadySignedIn as authorizationPages_sometimesAlreadySignedIn, sometimesCheckNumber as authorizationPages_sometimesCheckNumber, sometimesConnectAgain as authorizationPages_sometimesConnectAgain, sometimesPleaseRetry as authorizationPages_sometimesPleaseRetry, sometimesSignInUnavailable as authorizationPages_sometimesSignInUnavailable, sometimesNotAllowed as authorizationPages_sometimesNotAllowed } from "./authorizationPages.ts";

/** Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment (spec/browserJoin.md) */
export type JoinScreen = "Opening" | "Loading" | "Phone" | "Code" | "Checking" | "Profile" | "Member" | "Blocked" | "Done" | "LeftForCloud";
/** Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment (spec/browserJoin.md) */
export type AuthMode = "AuthPending" | "OtpMode" | "CloudMode";
/** Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment (spec/browserJoin.md) */
export type CheckState = "NoCheck" | "CheckRunning" | "CheckPassed" | "CheckBroken";
/** Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment (spec/browserJoin.md) */
export type Pending = "Idle" | "StartingCode" | "VerifyingCode" | "ResendingCode" | "SavingProfile" | "OpeningCloud";
/** Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment (spec/browserJoin.md) */
export type BlockReason = "NoBlock" | "UnderAge" | "InviteOnly" | "InReview" | "NotValid" | "OtherReason";
/** Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment (spec/browserJoin.md) */
export type FlowNotice = "NoNotice" | "ApiUnreachable" | "SessionEnded" | "AccountChanged";
/** Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment (spec/browserJoin.md) */
export type InlineError = "NoError" | "InvalidPhone" | "CheckPending" | "CheckFailed" | "CheckRejected" | "CheckAgain" | "RateLimited" | "CodeFormat" | "InvalidCode" | "NewCodeSent" | "ProfileIncomplete" | "InvalidBirthdate" | "CloudUnavailable" | "RequestFailed";
/** Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment (spec/browserJoin.md) */
export interface JoinPage { screen: JoinScreen; auth: AuthMode; check: CheckState; pending: Pending; reason: BlockReason; notice: FlowNotice; formError: InlineError; account: number; inviteOnly: boolean; viaAgent: boolean; addressClean: boolean; formHasValues: boolean; birthdayGiven: boolean; consented: boolean }
/** Story: See where I stand before I do anything / The page shows the step that the current session allows (spec/browserJoin.md) */
export type SessionResult = "SignedOut" | "ReadFailed" | "MayJoin" | "AlreadyIn" | "MayNotJoin";
/** Story: See where I stand before I do anything / The page shows the step that the current session allows (spec/browserJoin.md) */
export interface SessionView { result: SessionResult; account: number; reason: BlockReason }
/** Story: Confirm my own phone / The page asks the server which sign-in to use and uses text codes when it cannot tell (spec/browserJoin.md) */
export type AuthLookup = "LookupFailed" | "ModeOtp" | "ModeCloud";
/** Story: Confirm my own phone / The phone step shows its parts from the sign-in mode (spec/browserJoin.md) */
export type PhoneButton = "PhoneButtonWaiting" | "PhoneButtonOpening" | "PhoneButtonCloud" | "PhoneButtonSending" | "PhoneButtonSend";
/** Story: Confirm my own phone / The phone step shows its parts from the sign-in mode (spec/browserJoin.md) */
export type PhoneSubmit = "NoPhoneSubmit" | "ContinueWithCloud" | "SendTheNumber";
/** Story: Confirm my own phone / The phone step shows its parts from the sign-in mode (spec/browserJoin.md) */
export interface PhoneStepParts { numberField: boolean; check: boolean; busy: boolean; button: PhoneButton; submit: PhoneSubmit }
/** Story: Confirm my own phone / A sent code opens the code step, and each answer uses up the security check (spec/browserJoin.md) */
export type StartResult = "CodeSent" | "StartRateLimited" | "StartCheckRejected" | "StartFailed";
/** Story: Confirm my own phone / Only a well-formed code goes to the server, and only a verified code signs the person in (spec/browserJoin.md) */
export type VerifyResult = "Verified" | "WrongCode" | "VerifyRateLimited" | "VerifyFailed";
/** Story: Confirm my details and join / The page sends the profile only with a name, a real birthday that is not after today and the text consent ticked (spec/browserJoin.md) */
export interface ProfileForm { nameGiven: boolean; birthday: authorizationPages_CalendarDate; today: authorizationPages_CalendarDate; consentTicked: boolean }
/** Story: Confirm my details and join / The server answer decides between done, blocked and a new sign-in (spec/browserJoin.md) */
export type JoinOutcome = "JoinedOk" | "JoinUnderAge" | "JoinInviteOnly" | "JoinReview" | "JoinAccountChanged" | "JoinUnauthorized" | "JoinInvalidInvitation" | "JoinInvalidBirthdate" | "JoinFailed";
/** Story: See where I stand before I do anything / The page shows the step that the current session allows (spec/browserJoin.md) */
export type SignedInResultSessionResult = Extract<SessionResult, "MayJoin" | "AlreadyIn" | "MayNotJoin">;
/** Story: See where I stand before I do anything / Only a signed-out page asks for a phone, and only a signed-in page shows a profile (spec/browserJoin.md) */
export type ScreenHasNoAccountJoinScreen = Extract<JoinScreen, "Opening" | "Loading" | "Phone" | "Code" | "Checking" | "LeftForCloud">;
/** Story: Confirm my details and join / A Career invitation stays in memory until the verified account agrees to join (spec/browserJoin.md) */
export type BrowserInvitationMayRetryJoinOutcome = Extract<JoinOutcome, "JoinInvalidBirthdate" | "JoinFailed">;

/** One variant per transition in the spec. */
export type Event =
  | { type: "openPage"; viaAgent: boolean; fragmentName: boolean }
  | { type: "loaded"; view: SessionView; appUnreachable: boolean; inviteOnly: boolean }
  | { type: "readAuthMode"; lookup: AuthLookup; checkOn: boolean }
  | { type: "settleCheck"; passed: boolean }
  | { type: "expireCheck" }
  | { type: "submitPhone"; phoneValid: boolean }
  | { type: "answerCodeStart"; started: StartResult }
  | { type: "submitCode"; codeDigitCount: number }
  | { type: "answerVerify"; verifyAnswer: VerifyResult }
  | { type: "resendCode" }
  | { type: "answerResend"; resent: StartResult }
  | { type: "changeNumber" }
  | { type: "continueWithPhone" }
  | { type: "answerCloudStart"; opened: boolean }
  | { type: "recheck"; view: SessionView }
  | { type: "editProfile"; birthdayGiven: boolean }
  | { type: "submitProfile"; form: ProfileForm }
  | { type: "answerJoin"; joinAnswer: JoinOutcome }
  | { type: "restoreCloudPrefill"; view: SessionView; fromAgent: boolean; hasFields: boolean };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/browserJoin.md","transitions":{"openPage":"Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment","loaded":"Story: See where I stand before I do anything / The page shows the step that the current session allows","readAuthMode":"Story: Confirm my own phone / The page asks the server which sign-in to use and uses text codes when it cannot tell","settleCheck":"Story: Confirm my own phone / The page sends a number only when it is valid and the security check passed","expireCheck":"Story: Confirm my own phone / The page sends a number only when it is valid and the security check passed","submitPhone":"Story: Confirm my own phone / The page sends a number only when it is valid and the security check passed","answerCodeStart":"Story: Confirm my own phone / A sent code opens the code step, and each answer uses up the security check","submitCode":"Story: Confirm my own phone / Only a well-formed code goes to the server, and only a verified code signs the person in","answerVerify":"Story: Confirm my own phone / Only a well-formed code goes to the server, and only a verified code signs the person in","resendCode":"Story: Confirm my own phone / A new code needs a new security check when the check is on","answerResend":"Story: Confirm my own phone / A new code needs a new security check when the check is on","changeNumber":"Story: Confirm my own phone / A new code needs a new security check when the check is on","continueWithPhone":"Story: Confirm my own phone / Cloud sign-in leaves the page to confirm the phone","answerCloudStart":"Story: Confirm my own phone / Cloud sign-in leaves the page to confirm the phone","recheck":"Story: Confirm my own phone / After sign-in the page reads the session again and shows its step","editProfile":"Story: Confirm my details and join / The page sends the profile only with a name, a real birthday that is not after today and the text consent ticked","submitProfile":"Story: Confirm my details and join / The page sends the profile only with a name, a real birthday that is not after today and the text consent ticked","answerJoin":"Story: Confirm my details and join / The server answer decides between done, blocked and a new sign-in","restoreCloudPrefill":"Story: Confirm my details and join / Profile values never pass from one account to another"},"guards":{"openPage":"Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment","loaded":"Story: See where I stand before I do anything / The page shows the step that the current session allows","readAuthMode":"Story: Confirm my own phone / The page asks the server which sign-in to use and uses text codes when it cannot tell","settleCheck":"Story: Confirm my own phone / The page sends a number only when it is valid and the security check passed","expireCheck":"Story: Confirm my own phone / The page sends a number only when it is valid and the security check passed","submitPhone":"Story: Confirm my own phone / The page sends a number only when it is valid and the security check passed","answerCodeStart":"Story: Confirm my own phone / A sent code opens the code step, and each answer uses up the security check","submitCode":"Story: Confirm my own phone / Only a well-formed code goes to the server, and only a verified code signs the person in","answerVerify":"Story: Confirm my own phone / Only a well-formed code goes to the server, and only a verified code signs the person in","resendCode":"Story: Confirm my own phone / A new code needs a new security check when the check is on","answerResend":"Story: Confirm my own phone / A new code needs a new security check when the check is on","changeNumber":"Story: Confirm my own phone / A new code needs a new security check when the check is on","continueWithPhone":"Story: Confirm my own phone / Cloud sign-in leaves the page to confirm the phone","answerCloudStart":"Story: Confirm my own phone / Cloud sign-in leaves the page to confirm the phone","recheck":"Story: Confirm my own phone / After sign-in the page reads the session again and shows its step","editProfile":"Story: Confirm my details and join / The page sends the profile only with a name, a real birthday that is not after today and the text consent ticked","submitProfile":"Story: Confirm my details and join / The page sends the profile only with a name, a real birthday that is not after today and the text consent ticked","answerJoin":"Story: Confirm my details and join / The server answer decides between done, blocked and a new sign-in","restoreCloudPrefill":"Story: Confirm my details and join / Profile values never pass from one account to another"},"schemas":{"JoinScreen":"Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment","AuthMode":"Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment","CheckState":"Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment","Pending":"Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment","BlockReason":"Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment","FlowNotice":"Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment","InlineError":"Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment","JoinPage":"Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment","SessionResult":"Story: See where I stand before I do anything / The page shows the step that the current session allows","SessionView":"Story: See where I stand before I do anything / The page shows the step that the current session allows","AuthLookup":"Story: Confirm my own phone / The page asks the server which sign-in to use and uses text codes when it cannot tell","PhoneButton":"Story: Confirm my own phone / The phone step shows its parts from the sign-in mode","PhoneSubmit":"Story: Confirm my own phone / The phone step shows its parts from the sign-in mode","PhoneStepParts":"Story: Confirm my own phone / The phone step shows its parts from the sign-in mode","StartResult":"Story: Confirm my own phone / A sent code opens the code step, and each answer uses up the security check","VerifyResult":"Story: Confirm my own phone / Only a well-formed code goes to the server, and only a verified code signs the person in","ProfileForm":"Story: Confirm my details and join / The page sends the profile only with a name, a real birthday that is not after today and the text consent ticked","JoinOutcome":"Story: Confirm my details and join / The server answer decides between done, blocked and a new sign-in","SignedInResultSessionResult":"Story: See where I stand before I do anything / The page shows the step that the current session allows","ScreenHasNoAccountJoinScreen":"Story: See where I stand before I do anything / Only a signed-out page asks for a phone, and only a signed-in page shows a profile","BrowserInvitationMayRetryJoinOutcome":"Story: Confirm my details and join / A Career invitation stays in memory until the verified account agrees to join"}};

/** Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment (spec/browserJoin.md) */
export const initial: JoinPage = { screen: "Opening", auth: "AuthPending", check: "NoCheck", pending: "Idle", reason: "NoBlock", notice: "NoNotice", formError: "NoError", account: 0, inviteOnly: false, viaAgent: false, addressClean: false, formHasValues: false, birthdayGiven: false, consented: false };
/** Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment (spec/browserJoin.md) */
export const fragmentNameMax: number = 50;
/** Story: Confirm my own phone / Only a well-formed code goes to the server, and only a verified code signs the person in (spec/browserJoin.md) */
export const codeDigitsMin: number = 4;
/** Story: Confirm my own phone / Only a well-formed code goes to the server, and only a verified code signs the person in (spec/browserJoin.md) */
export const codeDigitsMax: number = 8;
/** Story: Confirm my details and join / The page sends the profile only with a name, a real birthday that is not after today and the text consent ticked (spec/browserJoin.md) */
export const formToday: authorizationPages_CalendarDate = { year: 2026, month: 11, day: 22 };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: JoinPage): boolean {
  return alwaysAddressCleanAfterOpening(current) && alwaysPhoneStepsHaveNoAccount(current) && alwaysAccountStepsHaveAccount(current) && alwaysBlockedHasReason(current) && alwaysCheckOnlyWithTextCodes(current) && alwaysCodeStepUsesTextCodes(current) && alwaysResendWithoutCheckOnly(current) && alwaysBirthdayOnlyOnProfile(current) && alwaysDoneNeedsConsent(current) && alwaysRequestBelongsToItsStep(current);
}

/** Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment (spec/browserJoin.md) @throws {never} */
//@ pure
export function fragmentNameKept(nameLength: number): number {
  return nameLength > fragmentNameMax ? fragmentNameMax : nameLength;
}

/** Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment (spec/browserJoin.md) @throws {never} */
//@ pure
export function lawFragmentNameKeptWithinLimit(nameLength: number): boolean {
  //@ ensures \result === true
  return fragmentNameKept(nameLength) <= fragmentNameMax;
}

/** Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment (spec/browserJoin.md) @throws {never} */
//@ pure
export function fragmentAgeAccepted(ageDigitsOnly: boolean, ageDigitCount: number, fragmentAge: number): boolean {
  return ageDigitsOnly && ageDigitCount >= 1 && ageDigitCount <= 3 && fragmentAge <= 120;
}

/** Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment (spec/browserJoin.md) @throws {never} */
//@ pure
export function canOpenPage(page: JoinPage): boolean {
  return page.screen === "Opening";
}

/** Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment (spec/browserJoin.md) @throws {never} */
//@ pure
export function openPage(page: JoinPage, viaAgent: boolean, fragmentName: boolean): JoinPage {
  //@ ensures (inv(page) && canOpenPage(page)) ==> alwaysAddressCleanAfterOpening(\result)
  //@ ensures (inv(page) && canOpenPage(page)) ==> alwaysPhoneStepsHaveNoAccount(\result)
  //@ ensures (inv(page) && canOpenPage(page)) ==> alwaysAccountStepsHaveAccount(\result)
  //@ ensures (inv(page) && canOpenPage(page)) ==> alwaysBlockedHasReason(\result)
  //@ ensures (inv(page) && canOpenPage(page)) ==> alwaysCheckOnlyWithTextCodes(\result)
  //@ ensures (inv(page) && canOpenPage(page)) ==> alwaysCodeStepUsesTextCodes(\result)
  //@ ensures (inv(page) && canOpenPage(page)) ==> alwaysResendWithoutCheckOnly(\result)
  //@ ensures (inv(page) && canOpenPage(page)) ==> alwaysBirthdayOnlyOnProfile(\result)
  //@ ensures (inv(page) && canOpenPage(page)) ==> alwaysDoneNeedsConsent(\result)
  //@ ensures (inv(page) && canOpenPage(page)) ==> alwaysRequestBelongsToItsStep(\result)
  //@ ensures (inv(page) && canOpenPage(page)) ==> stepCodeRequestNeedsPassedCheck(page, "openPage", \result)
  //@ ensures (inv(page) && canOpenPage(page)) ==> stepCheckSpentAfterCodeStart(page, "openPage", \result)
  //@ ensures (inv(page) && canOpenPage(page)) ==> stepJoinAnswerClearsBirthday(page, "openPage", \result)
  //@ ensures (inv(page) && canOpenPage(page)) ==> stepFormClearedWhenAccountLeaves(page, \result)
  //@ ensures (inv(page) && canOpenPage(page)) ==> stepSignInKeepsFormValues(page, "openPage", \result)
  //@ ensures (inv(page) && canOpenPage(page)) ==> stepDoneFollowsSavedProfile(page, "openPage", \result)
  //@ ensures (inv(page) && canOpenPage(page)) ==> stepOneRequestAtATime(page, \result)
  return { ...page, screen: "Loading", viaAgent: viaAgent, addressClean: true, formHasValues: fragmentName, birthdayGiven: false };
}

/** Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment (spec/browserJoin.md) @throws {never} */
//@ pure
export function lawFragmentNeverGivesBirthday(page: JoinPage, viaAgent: boolean, fragmentName: boolean): boolean {
  //@ ensures \result === true
  return !openPage(page, viaAgent, fragmentName).birthdayGiven;
}

/** Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment (spec/browserJoin.md) @throws {never} */
//@ pure
export function alwaysAddressCleanAfterOpening(page: JoinPage): boolean {
  return !(page.screen !== "Opening") || page.addressClean;
}

/** Story: Open the join page from my agent's link / The page takes the approved name from the fragment and then removes the fragment (spec/browserJoin.md) @throws {never} */
//@ pure
export function lawFragmentAgeNeverAboveLimit(ageDigitsOnly: boolean, ageDigitCount: number, fragmentAge: number): boolean {
  //@ ensures \result === true
  return !(!ageDigitsOnly || ageDigitCount < 1 || ageDigitCount > 3 || fragmentAge > 120) || !fragmentAgeAccepted(ageDigitsOnly, ageDigitCount, fragmentAge);
}

/** Story: See where I stand before I do anything / The page shows the step that the current session allows (spec/browserJoin.md) @throws {never} */
//@ pure
export function signedInResult(result: SessionResult): boolean {
  return result === "MayJoin" || result === "AlreadyIn" || result === "MayNotJoin";
}

/** Story: See where I stand before I do anything / The page shows the step that the current session allows (spec/browserJoin.md) @throws {never} */
//@ pure
export function sessionConsistent(view: SessionView): boolean {
  return signedInResult(view.result) ? view.account > 0 : view.account === 0;
}

/** Story: See where I stand before I do anything / The page shows the step that the current session allows (spec/browserJoin.md) @throws {never} */
//@ pure
export function screenFor(view: SessionView): JoinScreen {
  return view.result === "MayJoin" ? "Profile" : (view.result === "AlreadyIn" ? "Member" : (view.result === "MayNotJoin" ? "Blocked" : "Phone"));
}

/** Story: See where I stand before I do anything / The page shows the step that the current session allows (spec/browserJoin.md) @throws {never} */
//@ pure
export function blockReasonFor(reason: BlockReason, inviteOnly: boolean): BlockReason {
  return reason === "NoBlock" ? (inviteOnly ? "InviteOnly" : "OtherReason") : reason;
}

/** Story: See where I stand before I do anything / The page shows the step that the current session allows (spec/browserJoin.md) @throws {never} */
//@ pure
export function reasonFor(view: SessionView, inviteOnly: boolean): BlockReason {
  return view.result === "MayNotJoin" ? blockReasonFor(view.reason, inviteOnly) : "NoBlock";
}

/** Story: See where I stand before I do anything / The page shows the step that the current session allows (spec/browserJoin.md) @throws {never} */
//@ pure
export function routed(view: SessionView, page: JoinPage, inviteOnly: boolean): JoinPage {
  return { ...page, screen: screenFor(view), reason: reasonFor(view, inviteOnly), account: view.account, inviteOnly: inviteOnly, pending: "Idle", formError: "NoError" };
}

/** Story: See where I stand before I do anything / The page shows the step that the current session allows (spec/browserJoin.md) @throws {never} */
//@ pure
export function minJoinAgeShown(appRead: boolean, appMinAge: number, pageMinAge: number): number {
  return appRead ? appMinAge : pageMinAge;
}

/** Story: See where I stand before I do anything / The page shows the step that the current session allows (spec/browserJoin.md) @throws {never} */
//@ pure
export function canLoaded(page: JoinPage, view: SessionView): boolean {
  return page.screen === "Loading" && sessionConsistent(view);
}

/** Story: See where I stand before I do anything / The page shows the step that the current session allows (spec/browserJoin.md) @throws {never} */
//@ pure
export function loaded(page: JoinPage, view: SessionView, appUnreachable: boolean, inviteOnly: boolean): JoinPage {
  //@ ensures (inv(page) && canLoaded(page, view)) ==> alwaysAddressCleanAfterOpening(\result)
  //@ ensures (inv(page) && canLoaded(page, view)) ==> alwaysPhoneStepsHaveNoAccount(\result)
  //@ ensures (inv(page) && canLoaded(page, view)) ==> alwaysAccountStepsHaveAccount(\result)
  //@ ensures (inv(page) && canLoaded(page, view)) ==> alwaysBlockedHasReason(\result)
  //@ ensures (inv(page) && canLoaded(page, view)) ==> alwaysCheckOnlyWithTextCodes(\result)
  //@ ensures (inv(page) && canLoaded(page, view)) ==> alwaysCodeStepUsesTextCodes(\result)
  //@ ensures (inv(page) && canLoaded(page, view)) ==> alwaysResendWithoutCheckOnly(\result)
  //@ ensures (inv(page) && canLoaded(page, view)) ==> alwaysBirthdayOnlyOnProfile(\result)
  //@ ensures (inv(page) && canLoaded(page, view)) ==> alwaysDoneNeedsConsent(\result)
  //@ ensures (inv(page) && canLoaded(page, view)) ==> alwaysRequestBelongsToItsStep(\result)
  //@ ensures (inv(page) && canLoaded(page, view)) ==> stepCodeRequestNeedsPassedCheck(page, "loaded", \result)
  //@ ensures (inv(page) && canLoaded(page, view)) ==> stepCheckSpentAfterCodeStart(page, "loaded", \result)
  //@ ensures (inv(page) && canLoaded(page, view)) ==> stepJoinAnswerClearsBirthday(page, "loaded", \result)
  //@ ensures (inv(page) && canLoaded(page, view)) ==> stepFormClearedWhenAccountLeaves(page, \result)
  //@ ensures (inv(page) && canLoaded(page, view)) ==> stepSignInKeepsFormValues(page, "loaded", \result)
  //@ ensures (inv(page) && canLoaded(page, view)) ==> stepDoneFollowsSavedProfile(page, "loaded", \result)
  //@ ensures (inv(page) && canLoaded(page, view)) ==> stepOneRequestAtATime(page, \result)
  const local_0: JoinPage = routed(view, page, inviteOnly);
  return { ...local_0, notice: appUnreachable ? "ApiUnreachable" : "NoNotice" };
}

/** Story: See where I stand before I do anything / The page shows the step that the current session allows (spec/browserJoin.md) @throws {never} */
//@ pure
export function lawSignedOutSeesPhone(view: SessionView): boolean {
  //@ ensures \result === true
  return !(!signedInResult(view.result)) || screenFor(view) === "Phone";
}

/** Story: See where I stand before I do anything / The page shows the step that the current session allows (spec/browserJoin.md) @throws {never} */
//@ pure
export function lawBlockedAlwaysHasReason(reason: BlockReason, inviteOnly: boolean): boolean {
  //@ ensures \result === true
  return blockReasonFor(reason, inviteOnly) !== "NoBlock";
}

/** Story: See where I stand before I do anything / Only a signed-out page asks for a phone, and only a signed-in page shows a profile (spec/browserJoin.md) @throws {never} */
//@ pure
export function screenHasNoAccount(screen: JoinScreen): boolean {
  return screen === "Opening" || screen === "Loading" || screen === "Phone" || screen === "Code" || screen === "Checking" || screen === "LeftForCloud";
}

/** Story: See where I stand before I do anything / Only a signed-out page asks for a phone, and only a signed-in page shows a profile (spec/browserJoin.md) @throws {never} */
//@ pure
export function alwaysPhoneStepsHaveNoAccount(page: JoinPage): boolean {
  return !screenHasNoAccount(page.screen) || page.account === 0;
}

/** Story: See where I stand before I do anything / Only a signed-out page asks for a phone, and only a signed-in page shows a profile (spec/browserJoin.md) @throws {never} */
//@ pure
export function alwaysAccountStepsHaveAccount(page: JoinPage): boolean {
  return !(!screenHasNoAccount(page.screen)) || page.account > 0;
}

/** Story: See where I stand before I do anything / Only a signed-out page asks for a phone, and only a signed-in page shows a profile (spec/browserJoin.md) @throws {never} */
//@ pure
export function alwaysBlockedHasReason(page: JoinPage): boolean {
  return (page.screen === "Blocked") === (page.reason !== "NoBlock");
}

/** Story: Confirm my own phone / The page asks the server which sign-in to use and uses text codes when it cannot tell (spec/browserJoin.md) @throws {never} */
//@ pure
export function authModeFor(lookup: AuthLookup): AuthMode {
  return lookup === "ModeCloud" ? "CloudMode" : "OtpMode";
}

/** Story: Confirm my own phone / The page asks the server which sign-in to use and uses text codes when it cannot tell (spec/browserJoin.md) @throws {never} */
//@ pure
export function canReadAuthMode(page: JoinPage): boolean {
  return page.auth === "AuthPending" && page.screen !== "Opening" && page.screen !== "Loading";
}

/** Story: Confirm my own phone / The page asks the server which sign-in to use and uses text codes when it cannot tell (spec/browserJoin.md) @throws {never} */
//@ pure
export function readAuthMode(page: JoinPage, lookup: AuthLookup, checkOn: boolean): JoinPage {
  //@ ensures (inv(page) && canReadAuthMode(page)) ==> alwaysAddressCleanAfterOpening(\result)
  //@ ensures (inv(page) && canReadAuthMode(page)) ==> alwaysPhoneStepsHaveNoAccount(\result)
  //@ ensures (inv(page) && canReadAuthMode(page)) ==> alwaysAccountStepsHaveAccount(\result)
  //@ ensures (inv(page) && canReadAuthMode(page)) ==> alwaysBlockedHasReason(\result)
  //@ ensures (inv(page) && canReadAuthMode(page)) ==> alwaysCheckOnlyWithTextCodes(\result)
  //@ ensures (inv(page) && canReadAuthMode(page)) ==> alwaysCodeStepUsesTextCodes(\result)
  //@ ensures (inv(page) && canReadAuthMode(page)) ==> alwaysResendWithoutCheckOnly(\result)
  //@ ensures (inv(page) && canReadAuthMode(page)) ==> alwaysBirthdayOnlyOnProfile(\result)
  //@ ensures (inv(page) && canReadAuthMode(page)) ==> alwaysDoneNeedsConsent(\result)
  //@ ensures (inv(page) && canReadAuthMode(page)) ==> alwaysRequestBelongsToItsStep(\result)
  //@ ensures (inv(page) && canReadAuthMode(page)) ==> stepCodeRequestNeedsPassedCheck(page, "readAuthMode", \result)
  //@ ensures (inv(page) && canReadAuthMode(page)) ==> stepCheckSpentAfterCodeStart(page, "readAuthMode", \result)
  //@ ensures (inv(page) && canReadAuthMode(page)) ==> stepJoinAnswerClearsBirthday(page, "readAuthMode", \result)
  //@ ensures (inv(page) && canReadAuthMode(page)) ==> stepFormClearedWhenAccountLeaves(page, \result)
  //@ ensures (inv(page) && canReadAuthMode(page)) ==> stepSignInKeepsFormValues(page, "readAuthMode", \result)
  //@ ensures (inv(page) && canReadAuthMode(page)) ==> stepDoneFollowsSavedProfile(page, "readAuthMode", \result)
  //@ ensures (inv(page) && canReadAuthMode(page)) ==> stepOneRequestAtATime(page, \result)
  return { ...page, auth: authModeFor(lookup), check: authModeFor(lookup) === "OtpMode" && checkOn ? "CheckRunning" : "NoCheck" };
}

/** Story: Confirm my own phone / The page asks the server which sign-in to use and uses text codes when it cannot tell (spec/browserJoin.md) @throws {never} */
//@ pure
export function phoneFormWaiting(page: JoinPage): boolean {
  return page.screen === "Phone" && page.auth === "AuthPending";
}

/** Story: Confirm my own phone / The page asks the server which sign-in to use and uses text codes when it cannot tell (spec/browserJoin.md) @throws {never} */
//@ pure
export function showsNumberForm(page: JoinPage): boolean {
  return page.screen === "Phone" && page.auth === "OtpMode";
}

/** Story: Confirm my own phone / The page asks the server which sign-in to use and uses text codes when it cannot tell (spec/browserJoin.md) @throws {never} */
//@ pure
export function showsCloudButton(page: JoinPage): boolean {
  return page.screen === "Phone" && page.auth === "CloudMode";
}

/** Story: Confirm my own phone / The page asks the server which sign-in to use and uses text codes when it cannot tell (spec/browserJoin.md) @throws {never} */
//@ pure
export function alwaysCheckOnlyWithTextCodes(page: JoinPage): boolean {
  return !(page.check !== "NoCheck") || page.auth === "OtpMode";
}

/** Story: Confirm my own phone / The page asks the server which sign-in to use and uses text codes when it cannot tell (spec/browserJoin.md) @throws {never} */
//@ pure
export function lawOnlyCloudAnswerUsesCloud(lookup: AuthLookup): boolean {
  //@ ensures \result === true
  return (authModeFor(lookup) === "CloudMode") === (lookup === "ModeCloud");
}

/** Story: Confirm my own phone / The phone step shows its parts from the sign-in mode (spec/browserJoin.md) @throws {never} */
//@ pure
export function phoneStepParts(formWaiting: boolean, numberForm: boolean, cloudButton: boolean, loading: boolean): PhoneStepParts {
  const local_1 = loading || formWaiting;
  return { numberField: !cloudButton && (numberForm || formWaiting), check: numberForm && !cloudButton, busy: local_1, button: formWaiting ? "PhoneButtonWaiting" : (cloudButton ? (loading ? "PhoneButtonOpening" : "PhoneButtonCloud") : (loading ? "PhoneButtonSending" : "PhoneButtonSend")), submit: local_1 ? "NoPhoneSubmit" : (cloudButton ? "ContinueWithCloud" : "SendTheNumber") };
}

/** Story: Confirm my own phone / The phone step shows its parts from the sign-in mode (spec/browserJoin.md) @throws {never} */
//@ pure
export function lawCloudSignInShowsNoNumberField(formWaiting: boolean, numberForm: boolean, loading: boolean): boolean {
  //@ ensures \result === true
  const local_2: PhoneStepParts = phoneStepParts(formWaiting, numberForm, true, loading);
  return !local_2.numberField && !local_2.check;
}

/** Story: Confirm my own phone / The phone step shows its parts from the sign-in mode (spec/browserJoin.md) @throws {never} */
//@ pure
export function lawBusyPhoneStepSendsNothing(numberForm: boolean, cloudButton: boolean): boolean {
  //@ ensures \result === true
  return phoneStepParts(true, numberForm, cloudButton, false).submit === "NoPhoneSubmit" && phoneStepParts(false, numberForm, cloudButton, true).submit === "NoPhoneSubmit";
}

/** Story: Confirm my own phone / The phone step shows its parts from the sign-in mode (spec/browserJoin.md) @throws {never} */
//@ pure
export function lawCheckNeedsTheNumberForm(formWaiting: boolean, numberForm: boolean, cloudButton: boolean, loading: boolean): boolean {
  //@ ensures \result === true
  return !phoneStepParts(formWaiting, numberForm, cloudButton, loading).check || (numberForm && !cloudButton);
}

/** Story: Confirm my own phone / The page sends a number only when it is valid and the security check passed (spec/browserJoin.md) @throws {never} */
//@ pure
export function canSettleCheck(page: JoinPage): boolean {
  return page.check === "CheckRunning";
}

/** Story: Confirm my own phone / The page sends a number only when it is valid and the security check passed (spec/browserJoin.md) @throws {never} */
//@ pure
export function settleCheck(page: JoinPage, passed: boolean): JoinPage {
  //@ ensures (inv(page) && canSettleCheck(page)) ==> alwaysAddressCleanAfterOpening(\result)
  //@ ensures (inv(page) && canSettleCheck(page)) ==> alwaysPhoneStepsHaveNoAccount(\result)
  //@ ensures (inv(page) && canSettleCheck(page)) ==> alwaysAccountStepsHaveAccount(\result)
  //@ ensures (inv(page) && canSettleCheck(page)) ==> alwaysBlockedHasReason(\result)
  //@ ensures (inv(page) && canSettleCheck(page)) ==> alwaysCheckOnlyWithTextCodes(\result)
  //@ ensures (inv(page) && canSettleCheck(page)) ==> alwaysCodeStepUsesTextCodes(\result)
  //@ ensures (inv(page) && canSettleCheck(page)) ==> alwaysResendWithoutCheckOnly(\result)
  //@ ensures (inv(page) && canSettleCheck(page)) ==> alwaysBirthdayOnlyOnProfile(\result)
  //@ ensures (inv(page) && canSettleCheck(page)) ==> alwaysDoneNeedsConsent(\result)
  //@ ensures (inv(page) && canSettleCheck(page)) ==> alwaysRequestBelongsToItsStep(\result)
  //@ ensures (inv(page) && canSettleCheck(page)) ==> stepCodeRequestNeedsPassedCheck(page, "settleCheck", \result)
  //@ ensures (inv(page) && canSettleCheck(page)) ==> stepCheckSpentAfterCodeStart(page, "settleCheck", \result)
  //@ ensures (inv(page) && canSettleCheck(page)) ==> stepJoinAnswerClearsBirthday(page, "settleCheck", \result)
  //@ ensures (inv(page) && canSettleCheck(page)) ==> stepFormClearedWhenAccountLeaves(page, \result)
  //@ ensures (inv(page) && canSettleCheck(page)) ==> stepSignInKeepsFormValues(page, "settleCheck", \result)
  //@ ensures (inv(page) && canSettleCheck(page)) ==> stepDoneFollowsSavedProfile(page, "settleCheck", \result)
  //@ ensures (inv(page) && canSettleCheck(page)) ==> stepOneRequestAtATime(page, \result)
  const local_3 = page.formError === "CheckPending" || page.formError === "CheckFailed";
  const local_4: InlineError = page.screen !== "Phone" ? page.formError : (!passed && (page.formError === "NoError" || local_3) ? "CheckFailed" : (passed && local_3 ? "NoError" : page.formError));
  return { ...page, check: passed ? "CheckPassed" : "CheckBroken", formError: local_4 };
}

/** Story: Confirm my own phone / The page sends a number only when it is valid and the security check passed (spec/browserJoin.md) @throws {never} */
//@ pure
export function canExpireCheck(page: JoinPage): boolean {
  return page.check === "CheckPassed";
}

/** Story: Confirm my own phone / The page sends a number only when it is valid and the security check passed (spec/browserJoin.md) @throws {never} */
//@ pure
export function expireCheck(page: JoinPage): JoinPage {
  //@ ensures (inv(page) && canExpireCheck(page)) ==> alwaysAddressCleanAfterOpening(\result)
  //@ ensures (inv(page) && canExpireCheck(page)) ==> alwaysPhoneStepsHaveNoAccount(\result)
  //@ ensures (inv(page) && canExpireCheck(page)) ==> alwaysAccountStepsHaveAccount(\result)
  //@ ensures (inv(page) && canExpireCheck(page)) ==> alwaysBlockedHasReason(\result)
  //@ ensures (inv(page) && canExpireCheck(page)) ==> alwaysCheckOnlyWithTextCodes(\result)
  //@ ensures (inv(page) && canExpireCheck(page)) ==> alwaysCodeStepUsesTextCodes(\result)
  //@ ensures (inv(page) && canExpireCheck(page)) ==> alwaysResendWithoutCheckOnly(\result)
  //@ ensures (inv(page) && canExpireCheck(page)) ==> alwaysBirthdayOnlyOnProfile(\result)
  //@ ensures (inv(page) && canExpireCheck(page)) ==> alwaysDoneNeedsConsent(\result)
  //@ ensures (inv(page) && canExpireCheck(page)) ==> alwaysRequestBelongsToItsStep(\result)
  //@ ensures (inv(page) && canExpireCheck(page)) ==> stepCodeRequestNeedsPassedCheck(page, "expireCheck", \result)
  //@ ensures (inv(page) && canExpireCheck(page)) ==> stepCheckSpentAfterCodeStart(page, "expireCheck", \result)
  //@ ensures (inv(page) && canExpireCheck(page)) ==> stepJoinAnswerClearsBirthday(page, "expireCheck", \result)
  //@ ensures (inv(page) && canExpireCheck(page)) ==> stepFormClearedWhenAccountLeaves(page, \result)
  //@ ensures (inv(page) && canExpireCheck(page)) ==> stepSignInKeepsFormValues(page, "expireCheck", \result)
  //@ ensures (inv(page) && canExpireCheck(page)) ==> stepDoneFollowsSavedProfile(page, "expireCheck", \result)
  //@ ensures (inv(page) && canExpireCheck(page)) ==> stepOneRequestAtATime(page, \result)
  return { ...page, check: "CheckRunning" };
}

/** Story: Confirm my own phone / The page sends a number only when it is valid and the security check passed (spec/browserJoin.md) @throws {never} */
//@ pure
export function canSubmitPhone(page: JoinPage): boolean {
  return page.screen === "Phone" && page.auth === "OtpMode" && page.pending === "Idle";
}

/** Story: Confirm my own phone / The page sends a number only when it is valid and the security check passed (spec/browserJoin.md) @throws {never} */
//@ pure
export function submitPhone(page: JoinPage, phoneValid: boolean): JoinPage {
  //@ ensures (inv(page) && canSubmitPhone(page)) ==> alwaysAddressCleanAfterOpening(\result)
  //@ ensures (inv(page) && canSubmitPhone(page)) ==> alwaysPhoneStepsHaveNoAccount(\result)
  //@ ensures (inv(page) && canSubmitPhone(page)) ==> alwaysAccountStepsHaveAccount(\result)
  //@ ensures (inv(page) && canSubmitPhone(page)) ==> alwaysBlockedHasReason(\result)
  //@ ensures (inv(page) && canSubmitPhone(page)) ==> alwaysCheckOnlyWithTextCodes(\result)
  //@ ensures (inv(page) && canSubmitPhone(page)) ==> alwaysCodeStepUsesTextCodes(\result)
  //@ ensures (inv(page) && canSubmitPhone(page)) ==> alwaysResendWithoutCheckOnly(\result)
  //@ ensures (inv(page) && canSubmitPhone(page)) ==> alwaysBirthdayOnlyOnProfile(\result)
  //@ ensures (inv(page) && canSubmitPhone(page)) ==> alwaysDoneNeedsConsent(\result)
  //@ ensures (inv(page) && canSubmitPhone(page)) ==> alwaysRequestBelongsToItsStep(\result)
  //@ ensures (inv(page) && canSubmitPhone(page)) ==> stepCodeRequestNeedsPassedCheck(page, "submitPhone", \result)
  //@ ensures (inv(page) && canSubmitPhone(page)) ==> stepCheckSpentAfterCodeStart(page, "submitPhone", \result)
  //@ ensures (inv(page) && canSubmitPhone(page)) ==> stepJoinAnswerClearsBirthday(page, "submitPhone", \result)
  //@ ensures (inv(page) && canSubmitPhone(page)) ==> stepFormClearedWhenAccountLeaves(page, \result)
  //@ ensures (inv(page) && canSubmitPhone(page)) ==> stepSignInKeepsFormValues(page, "submitPhone", \result)
  //@ ensures (inv(page) && canSubmitPhone(page)) ==> stepDoneFollowsSavedProfile(page, "submitPhone", \result)
  //@ ensures (inv(page) && canSubmitPhone(page)) ==> stepOneRequestAtATime(page, \result)
  return !phoneValid ? ({ ...page, formError: "InvalidPhone" } as JoinPage) : (page.check === "CheckRunning" ? ({ ...page, formError: "CheckPending" } as JoinPage) : (page.check === "CheckBroken" ? ({ ...page, formError: "CheckFailed" } as JoinPage) : ({ ...page, pending: "StartingCode", formError: "NoError" } as JoinPage)));
}

/** Story: Confirm my own phone / The page sends a number only when it is valid and the security check passed (spec/browserJoin.md) @throws {never} */
//@ pure
export function stepCodeRequestNeedsPassedCheck(before: JoinPage, via: string, after: JoinPage): boolean {
  return !(via === "submitPhone" && after.pending === "StartingCode") || (before.check === "CheckPassed" || before.check === "NoCheck");
}

/** Story: Confirm my own phone / A sent code opens the code step, and each answer uses up the security check (spec/browserJoin.md) @throws {never} */
//@ pure
export function startError(started: StartResult): InlineError {
  return started === "CodeSent" ? "NewCodeSent" : (started === "StartRateLimited" ? "RateLimited" : (started === "StartCheckRejected" ? "CheckRejected" : "RequestFailed"));
}

/** Story: Confirm my own phone / A sent code opens the code step, and each answer uses up the security check (spec/browserJoin.md) @throws {never} */
//@ pure
export function canAnswerCodeStart(page: JoinPage): boolean {
  return page.pending === "StartingCode";
}

/** Story: Confirm my own phone / A sent code opens the code step, and each answer uses up the security check (spec/browserJoin.md) @throws {never} */
//@ pure
export function answerCodeStart(page: JoinPage, started: StartResult): JoinPage {
  //@ ensures (inv(page) && canAnswerCodeStart(page)) ==> alwaysAddressCleanAfterOpening(\result)
  //@ ensures (inv(page) && canAnswerCodeStart(page)) ==> alwaysPhoneStepsHaveNoAccount(\result)
  //@ ensures (inv(page) && canAnswerCodeStart(page)) ==> alwaysAccountStepsHaveAccount(\result)
  //@ ensures (inv(page) && canAnswerCodeStart(page)) ==> alwaysBlockedHasReason(\result)
  //@ ensures (inv(page) && canAnswerCodeStart(page)) ==> alwaysCheckOnlyWithTextCodes(\result)
  //@ ensures (inv(page) && canAnswerCodeStart(page)) ==> alwaysCodeStepUsesTextCodes(\result)
  //@ ensures (inv(page) && canAnswerCodeStart(page)) ==> alwaysResendWithoutCheckOnly(\result)
  //@ ensures (inv(page) && canAnswerCodeStart(page)) ==> alwaysBirthdayOnlyOnProfile(\result)
  //@ ensures (inv(page) && canAnswerCodeStart(page)) ==> alwaysDoneNeedsConsent(\result)
  //@ ensures (inv(page) && canAnswerCodeStart(page)) ==> alwaysRequestBelongsToItsStep(\result)
  //@ ensures (inv(page) && canAnswerCodeStart(page)) ==> stepCodeRequestNeedsPassedCheck(page, "answerCodeStart", \result)
  //@ ensures (inv(page) && canAnswerCodeStart(page)) ==> stepCheckSpentAfterCodeStart(page, "answerCodeStart", \result)
  //@ ensures (inv(page) && canAnswerCodeStart(page)) ==> stepJoinAnswerClearsBirthday(page, "answerCodeStart", \result)
  //@ ensures (inv(page) && canAnswerCodeStart(page)) ==> stepFormClearedWhenAccountLeaves(page, \result)
  //@ ensures (inv(page) && canAnswerCodeStart(page)) ==> stepSignInKeepsFormValues(page, "answerCodeStart", \result)
  //@ ensures (inv(page) && canAnswerCodeStart(page)) ==> stepDoneFollowsSavedProfile(page, "answerCodeStart", \result)
  //@ ensures (inv(page) && canAnswerCodeStart(page)) ==> stepOneRequestAtATime(page, \result)
  const local_5: CheckState = page.check === "NoCheck" ? "NoCheck" : "CheckRunning";
  return started === "CodeSent" ? ({ ...page, pending: "Idle", check: local_5, screen: "Code", formError: "NoError" } as JoinPage) : ({ ...page, pending: "Idle", check: local_5, formError: startError(started) } as JoinPage);
}

/** Story: Confirm my own phone / A sent code opens the code step, and each answer uses up the security check (spec/browserJoin.md) @throws {never} */
//@ pure
export function stepCheckSpentAfterCodeStart(before: JoinPage, via: string, after: JoinPage): boolean {
  return !(via === "answerCodeStart") || after.check !== "CheckPassed";
}

/** Story: Confirm my own phone / A sent code opens the code step, and each answer uses up the security check (spec/browserJoin.md) @throws {never} */
//@ pure
export function alwaysCodeStepUsesTextCodes(page: JoinPage): boolean {
  return !(page.screen === "Code") || page.auth === "OtpMode";
}

/** Story: Confirm my own phone / Only a well-formed code goes to the server, and only a verified code signs the person in (spec/browserJoin.md) @throws {never} */
//@ pure
export function codeLengthAccepted(codeDigitCount: number): boolean {
  return codeDigitCount >= codeDigitsMin && codeDigitCount <= codeDigitsMax;
}

/** Story: Confirm my own phone / Only a well-formed code goes to the server, and only a verified code signs the person in (spec/browserJoin.md) @throws {never} */
//@ pure
export function canSubmitCode(page: JoinPage): boolean {
  return page.screen === "Code" && page.pending === "Idle";
}

/** Story: Confirm my own phone / Only a well-formed code goes to the server, and only a verified code signs the person in (spec/browserJoin.md) @throws {never} */
//@ pure
export function submitCode(page: JoinPage, codeDigitCount: number): JoinPage {
  //@ ensures (inv(page) && canSubmitCode(page)) ==> alwaysAddressCleanAfterOpening(\result)
  //@ ensures (inv(page) && canSubmitCode(page)) ==> alwaysPhoneStepsHaveNoAccount(\result)
  //@ ensures (inv(page) && canSubmitCode(page)) ==> alwaysAccountStepsHaveAccount(\result)
  //@ ensures (inv(page) && canSubmitCode(page)) ==> alwaysBlockedHasReason(\result)
  //@ ensures (inv(page) && canSubmitCode(page)) ==> alwaysCheckOnlyWithTextCodes(\result)
  //@ ensures (inv(page) && canSubmitCode(page)) ==> alwaysCodeStepUsesTextCodes(\result)
  //@ ensures (inv(page) && canSubmitCode(page)) ==> alwaysResendWithoutCheckOnly(\result)
  //@ ensures (inv(page) && canSubmitCode(page)) ==> alwaysBirthdayOnlyOnProfile(\result)
  //@ ensures (inv(page) && canSubmitCode(page)) ==> alwaysDoneNeedsConsent(\result)
  //@ ensures (inv(page) && canSubmitCode(page)) ==> alwaysRequestBelongsToItsStep(\result)
  //@ ensures (inv(page) && canSubmitCode(page)) ==> stepCodeRequestNeedsPassedCheck(page, "submitCode", \result)
  //@ ensures (inv(page) && canSubmitCode(page)) ==> stepCheckSpentAfterCodeStart(page, "submitCode", \result)
  //@ ensures (inv(page) && canSubmitCode(page)) ==> stepJoinAnswerClearsBirthday(page, "submitCode", \result)
  //@ ensures (inv(page) && canSubmitCode(page)) ==> stepFormClearedWhenAccountLeaves(page, \result)
  //@ ensures (inv(page) && canSubmitCode(page)) ==> stepSignInKeepsFormValues(page, "submitCode", \result)
  //@ ensures (inv(page) && canSubmitCode(page)) ==> stepDoneFollowsSavedProfile(page, "submitCode", \result)
  //@ ensures (inv(page) && canSubmitCode(page)) ==> stepOneRequestAtATime(page, \result)
  return codeLengthAccepted(codeDigitCount) ? ({ ...page, pending: "VerifyingCode" } as JoinPage) : ({ ...page, formError: "CodeFormat" } as JoinPage);
}

/** Story: Confirm my own phone / Only a well-formed code goes to the server, and only a verified code signs the person in (spec/browserJoin.md) @throws {never} */
//@ pure
export function lawCodeOutsideLimitsNeverVerified(page: JoinPage, codeDigitCount: number): boolean {
  //@ ensures \result === true
  return !(codeDigitCount < codeDigitsMin || codeDigitCount > codeDigitsMax) || submitCode(page, codeDigitCount).pending === page.pending;
}

/** Story: Confirm my own phone / Only a well-formed code goes to the server, and only a verified code signs the person in (spec/browserJoin.md) @throws {never} */
//@ pure
export function canAnswerVerify(page: JoinPage): boolean {
  return page.pending === "VerifyingCode";
}

/** Story: Confirm my own phone / Only a well-formed code goes to the server, and only a verified code signs the person in (spec/browserJoin.md) @throws {never} */
//@ pure
export function answerVerify(page: JoinPage, verifyAnswer: VerifyResult): JoinPage {
  //@ ensures (inv(page) && canAnswerVerify(page)) ==> alwaysAddressCleanAfterOpening(\result)
  //@ ensures (inv(page) && canAnswerVerify(page)) ==> alwaysPhoneStepsHaveNoAccount(\result)
  //@ ensures (inv(page) && canAnswerVerify(page)) ==> alwaysAccountStepsHaveAccount(\result)
  //@ ensures (inv(page) && canAnswerVerify(page)) ==> alwaysBlockedHasReason(\result)
  //@ ensures (inv(page) && canAnswerVerify(page)) ==> alwaysCheckOnlyWithTextCodes(\result)
  //@ ensures (inv(page) && canAnswerVerify(page)) ==> alwaysCodeStepUsesTextCodes(\result)
  //@ ensures (inv(page) && canAnswerVerify(page)) ==> alwaysResendWithoutCheckOnly(\result)
  //@ ensures (inv(page) && canAnswerVerify(page)) ==> alwaysBirthdayOnlyOnProfile(\result)
  //@ ensures (inv(page) && canAnswerVerify(page)) ==> alwaysDoneNeedsConsent(\result)
  //@ ensures (inv(page) && canAnswerVerify(page)) ==> alwaysRequestBelongsToItsStep(\result)
  //@ ensures (inv(page) && canAnswerVerify(page)) ==> stepCodeRequestNeedsPassedCheck(page, "answerVerify", \result)
  //@ ensures (inv(page) && canAnswerVerify(page)) ==> stepCheckSpentAfterCodeStart(page, "answerVerify", \result)
  //@ ensures (inv(page) && canAnswerVerify(page)) ==> stepJoinAnswerClearsBirthday(page, "answerVerify", \result)
  //@ ensures (inv(page) && canAnswerVerify(page)) ==> stepFormClearedWhenAccountLeaves(page, \result)
  //@ ensures (inv(page) && canAnswerVerify(page)) ==> stepSignInKeepsFormValues(page, "answerVerify", \result)
  //@ ensures (inv(page) && canAnswerVerify(page)) ==> stepDoneFollowsSavedProfile(page, "answerVerify", \result)
  //@ ensures (inv(page) && canAnswerVerify(page)) ==> stepOneRequestAtATime(page, \result)
  return verifyAnswer === "Verified" ? ({ ...page, pending: "Idle", screen: "Checking", notice: "NoNotice", formError: "NoError" } as JoinPage) : (verifyAnswer === "WrongCode" ? ({ ...page, pending: "Idle", formError: "InvalidCode" } as JoinPage) : (verifyAnswer === "VerifyRateLimited" ? ({ ...page, pending: "Idle", formError: "RateLimited" } as JoinPage) : ({ ...page, pending: "Idle", formError: "RequestFailed" } as JoinPage)));
}

/** Story: Confirm my own phone / A new code needs a new security check when the check is on (spec/browserJoin.md) @throws {never} */
//@ pure
export function canResendCode(page: JoinPage): boolean {
  return page.screen === "Code" && page.pending === "Idle";
}

/** Story: Confirm my own phone / A new code needs a new security check when the check is on (spec/browserJoin.md) @throws {never} */
//@ pure
export function resendCode(page: JoinPage): JoinPage {
  //@ ensures (inv(page) && canResendCode(page)) ==> alwaysAddressCleanAfterOpening(\result)
  //@ ensures (inv(page) && canResendCode(page)) ==> alwaysPhoneStepsHaveNoAccount(\result)
  //@ ensures (inv(page) && canResendCode(page)) ==> alwaysAccountStepsHaveAccount(\result)
  //@ ensures (inv(page) && canResendCode(page)) ==> alwaysBlockedHasReason(\result)
  //@ ensures (inv(page) && canResendCode(page)) ==> alwaysCheckOnlyWithTextCodes(\result)
  //@ ensures (inv(page) && canResendCode(page)) ==> alwaysCodeStepUsesTextCodes(\result)
  //@ ensures (inv(page) && canResendCode(page)) ==> alwaysResendWithoutCheckOnly(\result)
  //@ ensures (inv(page) && canResendCode(page)) ==> alwaysBirthdayOnlyOnProfile(\result)
  //@ ensures (inv(page) && canResendCode(page)) ==> alwaysDoneNeedsConsent(\result)
  //@ ensures (inv(page) && canResendCode(page)) ==> alwaysRequestBelongsToItsStep(\result)
  //@ ensures (inv(page) && canResendCode(page)) ==> stepCodeRequestNeedsPassedCheck(page, "resendCode", \result)
  //@ ensures (inv(page) && canResendCode(page)) ==> stepCheckSpentAfterCodeStart(page, "resendCode", \result)
  //@ ensures (inv(page) && canResendCode(page)) ==> stepJoinAnswerClearsBirthday(page, "resendCode", \result)
  //@ ensures (inv(page) && canResendCode(page)) ==> stepFormClearedWhenAccountLeaves(page, \result)
  //@ ensures (inv(page) && canResendCode(page)) ==> stepSignInKeepsFormValues(page, "resendCode", \result)
  //@ ensures (inv(page) && canResendCode(page)) ==> stepDoneFollowsSavedProfile(page, "resendCode", \result)
  //@ ensures (inv(page) && canResendCode(page)) ==> stepOneRequestAtATime(page, \result)
  return page.check !== "NoCheck" ? ({ ...page, screen: "Phone", formError: "CheckAgain" } as JoinPage) : ({ ...page, pending: "ResendingCode" } as JoinPage);
}

/** Story: Confirm my own phone / A new code needs a new security check when the check is on (spec/browserJoin.md) @throws {never} */
//@ pure
export function canAnswerResend(page: JoinPage): boolean {
  return page.pending === "ResendingCode";
}

/** Story: Confirm my own phone / A new code needs a new security check when the check is on (spec/browserJoin.md) @throws {never} */
//@ pure
export function answerResend(page: JoinPage, resent: StartResult): JoinPage {
  //@ ensures (inv(page) && canAnswerResend(page)) ==> alwaysAddressCleanAfterOpening(\result)
  //@ ensures (inv(page) && canAnswerResend(page)) ==> alwaysPhoneStepsHaveNoAccount(\result)
  //@ ensures (inv(page) && canAnswerResend(page)) ==> alwaysAccountStepsHaveAccount(\result)
  //@ ensures (inv(page) && canAnswerResend(page)) ==> alwaysBlockedHasReason(\result)
  //@ ensures (inv(page) && canAnswerResend(page)) ==> alwaysCheckOnlyWithTextCodes(\result)
  //@ ensures (inv(page) && canAnswerResend(page)) ==> alwaysCodeStepUsesTextCodes(\result)
  //@ ensures (inv(page) && canAnswerResend(page)) ==> alwaysResendWithoutCheckOnly(\result)
  //@ ensures (inv(page) && canAnswerResend(page)) ==> alwaysBirthdayOnlyOnProfile(\result)
  //@ ensures (inv(page) && canAnswerResend(page)) ==> alwaysDoneNeedsConsent(\result)
  //@ ensures (inv(page) && canAnswerResend(page)) ==> alwaysRequestBelongsToItsStep(\result)
  //@ ensures (inv(page) && canAnswerResend(page)) ==> stepCodeRequestNeedsPassedCheck(page, "answerResend", \result)
  //@ ensures (inv(page) && canAnswerResend(page)) ==> stepCheckSpentAfterCodeStart(page, "answerResend", \result)
  //@ ensures (inv(page) && canAnswerResend(page)) ==> stepJoinAnswerClearsBirthday(page, "answerResend", \result)
  //@ ensures (inv(page) && canAnswerResend(page)) ==> stepFormClearedWhenAccountLeaves(page, \result)
  //@ ensures (inv(page) && canAnswerResend(page)) ==> stepSignInKeepsFormValues(page, "answerResend", \result)
  //@ ensures (inv(page) && canAnswerResend(page)) ==> stepDoneFollowsSavedProfile(page, "answerResend", \result)
  //@ ensures (inv(page) && canAnswerResend(page)) ==> stepOneRequestAtATime(page, \result)
  return { ...page, pending: "Idle", formError: startError(resent) };
}

/** Story: Confirm my own phone / A new code needs a new security check when the check is on (spec/browserJoin.md) @throws {never} */
//@ pure
export function canChangeNumber(page: JoinPage): boolean {
  return page.screen === "Code" && page.pending === "Idle";
}

/** Story: Confirm my own phone / A new code needs a new security check when the check is on (spec/browserJoin.md) @throws {never} */
//@ pure
export function changeNumber(page: JoinPage): JoinPage {
  //@ ensures (inv(page) && canChangeNumber(page)) ==> alwaysAddressCleanAfterOpening(\result)
  //@ ensures (inv(page) && canChangeNumber(page)) ==> alwaysPhoneStepsHaveNoAccount(\result)
  //@ ensures (inv(page) && canChangeNumber(page)) ==> alwaysAccountStepsHaveAccount(\result)
  //@ ensures (inv(page) && canChangeNumber(page)) ==> alwaysBlockedHasReason(\result)
  //@ ensures (inv(page) && canChangeNumber(page)) ==> alwaysCheckOnlyWithTextCodes(\result)
  //@ ensures (inv(page) && canChangeNumber(page)) ==> alwaysCodeStepUsesTextCodes(\result)
  //@ ensures (inv(page) && canChangeNumber(page)) ==> alwaysResendWithoutCheckOnly(\result)
  //@ ensures (inv(page) && canChangeNumber(page)) ==> alwaysBirthdayOnlyOnProfile(\result)
  //@ ensures (inv(page) && canChangeNumber(page)) ==> alwaysDoneNeedsConsent(\result)
  //@ ensures (inv(page) && canChangeNumber(page)) ==> alwaysRequestBelongsToItsStep(\result)
  //@ ensures (inv(page) && canChangeNumber(page)) ==> stepCodeRequestNeedsPassedCheck(page, "changeNumber", \result)
  //@ ensures (inv(page) && canChangeNumber(page)) ==> stepCheckSpentAfterCodeStart(page, "changeNumber", \result)
  //@ ensures (inv(page) && canChangeNumber(page)) ==> stepJoinAnswerClearsBirthday(page, "changeNumber", \result)
  //@ ensures (inv(page) && canChangeNumber(page)) ==> stepFormClearedWhenAccountLeaves(page, \result)
  //@ ensures (inv(page) && canChangeNumber(page)) ==> stepSignInKeepsFormValues(page, "changeNumber", \result)
  //@ ensures (inv(page) && canChangeNumber(page)) ==> stepDoneFollowsSavedProfile(page, "changeNumber", \result)
  //@ ensures (inv(page) && canChangeNumber(page)) ==> stepOneRequestAtATime(page, \result)
  return { ...page, screen: "Phone", formError: "NoError" };
}

/** Story: Confirm my own phone / A new code needs a new security check when the check is on (spec/browserJoin.md) @throws {never} */
//@ pure
export function alwaysResendWithoutCheckOnly(page: JoinPage): boolean {
  return !(page.pending === "ResendingCode") || page.check === "NoCheck";
}

/** Story: Confirm my own phone / Cloud sign-in leaves the page to confirm the phone (spec/browserJoin.md) @throws {never} */
//@ pure
export function canContinueWithPhone(page: JoinPage): boolean {
  return page.screen === "Phone" && page.auth === "CloudMode" && page.pending === "Idle";
}

/** Story: Confirm my own phone / Cloud sign-in leaves the page to confirm the phone (spec/browserJoin.md) @throws {never} */
//@ pure
export function continueWithPhone(page: JoinPage): JoinPage {
  //@ ensures (inv(page) && canContinueWithPhone(page)) ==> alwaysAddressCleanAfterOpening(\result)
  //@ ensures (inv(page) && canContinueWithPhone(page)) ==> alwaysPhoneStepsHaveNoAccount(\result)
  //@ ensures (inv(page) && canContinueWithPhone(page)) ==> alwaysAccountStepsHaveAccount(\result)
  //@ ensures (inv(page) && canContinueWithPhone(page)) ==> alwaysBlockedHasReason(\result)
  //@ ensures (inv(page) && canContinueWithPhone(page)) ==> alwaysCheckOnlyWithTextCodes(\result)
  //@ ensures (inv(page) && canContinueWithPhone(page)) ==> alwaysCodeStepUsesTextCodes(\result)
  //@ ensures (inv(page) && canContinueWithPhone(page)) ==> alwaysResendWithoutCheckOnly(\result)
  //@ ensures (inv(page) && canContinueWithPhone(page)) ==> alwaysBirthdayOnlyOnProfile(\result)
  //@ ensures (inv(page) && canContinueWithPhone(page)) ==> alwaysDoneNeedsConsent(\result)
  //@ ensures (inv(page) && canContinueWithPhone(page)) ==> alwaysRequestBelongsToItsStep(\result)
  //@ ensures (inv(page) && canContinueWithPhone(page)) ==> stepCodeRequestNeedsPassedCheck(page, "continueWithPhone", \result)
  //@ ensures (inv(page) && canContinueWithPhone(page)) ==> stepCheckSpentAfterCodeStart(page, "continueWithPhone", \result)
  //@ ensures (inv(page) && canContinueWithPhone(page)) ==> stepJoinAnswerClearsBirthday(page, "continueWithPhone", \result)
  //@ ensures (inv(page) && canContinueWithPhone(page)) ==> stepFormClearedWhenAccountLeaves(page, \result)
  //@ ensures (inv(page) && canContinueWithPhone(page)) ==> stepSignInKeepsFormValues(page, "continueWithPhone", \result)
  //@ ensures (inv(page) && canContinueWithPhone(page)) ==> stepDoneFollowsSavedProfile(page, "continueWithPhone", \result)
  //@ ensures (inv(page) && canContinueWithPhone(page)) ==> stepOneRequestAtATime(page, \result)
  return { ...page, pending: "OpeningCloud" };
}

/** Story: Confirm my own phone / Cloud sign-in leaves the page to confirm the phone (spec/browserJoin.md) @throws {never} */
//@ pure
export function canAnswerCloudStart(page: JoinPage): boolean {
  return page.pending === "OpeningCloud";
}

/** Story: Confirm my own phone / Cloud sign-in leaves the page to confirm the phone (spec/browserJoin.md) @throws {never} */
//@ pure
export function answerCloudStart(page: JoinPage, opened: boolean): JoinPage {
  //@ ensures (inv(page) && canAnswerCloudStart(page)) ==> alwaysAddressCleanAfterOpening(\result)
  //@ ensures (inv(page) && canAnswerCloudStart(page)) ==> alwaysPhoneStepsHaveNoAccount(\result)
  //@ ensures (inv(page) && canAnswerCloudStart(page)) ==> alwaysAccountStepsHaveAccount(\result)
  //@ ensures (inv(page) && canAnswerCloudStart(page)) ==> alwaysBlockedHasReason(\result)
  //@ ensures (inv(page) && canAnswerCloudStart(page)) ==> alwaysCheckOnlyWithTextCodes(\result)
  //@ ensures (inv(page) && canAnswerCloudStart(page)) ==> alwaysCodeStepUsesTextCodes(\result)
  //@ ensures (inv(page) && canAnswerCloudStart(page)) ==> alwaysResendWithoutCheckOnly(\result)
  //@ ensures (inv(page) && canAnswerCloudStart(page)) ==> alwaysBirthdayOnlyOnProfile(\result)
  //@ ensures (inv(page) && canAnswerCloudStart(page)) ==> alwaysDoneNeedsConsent(\result)
  //@ ensures (inv(page) && canAnswerCloudStart(page)) ==> alwaysRequestBelongsToItsStep(\result)
  //@ ensures (inv(page) && canAnswerCloudStart(page)) ==> stepCodeRequestNeedsPassedCheck(page, "answerCloudStart", \result)
  //@ ensures (inv(page) && canAnswerCloudStart(page)) ==> stepCheckSpentAfterCodeStart(page, "answerCloudStart", \result)
  //@ ensures (inv(page) && canAnswerCloudStart(page)) ==> stepJoinAnswerClearsBirthday(page, "answerCloudStart", \result)
  //@ ensures (inv(page) && canAnswerCloudStart(page)) ==> stepFormClearedWhenAccountLeaves(page, \result)
  //@ ensures (inv(page) && canAnswerCloudStart(page)) ==> stepSignInKeepsFormValues(page, "answerCloudStart", \result)
  //@ ensures (inv(page) && canAnswerCloudStart(page)) ==> stepDoneFollowsSavedProfile(page, "answerCloudStart", \result)
  //@ ensures (inv(page) && canAnswerCloudStart(page)) ==> stepOneRequestAtATime(page, \result)
  return opened ? ({ ...page, pending: "Idle", screen: "LeftForCloud" } as JoinPage) : ({ ...page, pending: "Idle", formError: "CloudUnavailable" } as JoinPage);
}

/** Story: Confirm my own phone / After sign-in the page reads the session again and shows its step (spec/browserJoin.md) @throws {never} */
//@ pure
export function canRecheck(page: JoinPage, view: SessionView): boolean {
  return page.screen === "Checking" && sessionConsistent(view);
}

/** Story: Confirm my own phone / After sign-in the page reads the session again and shows its step (spec/browserJoin.md) @throws {never} */
//@ pure
export function recheck(page: JoinPage, view: SessionView): JoinPage {
  //@ ensures (inv(page) && canRecheck(page, view)) ==> alwaysAddressCleanAfterOpening(\result)
  //@ ensures (inv(page) && canRecheck(page, view)) ==> alwaysPhoneStepsHaveNoAccount(\result)
  //@ ensures (inv(page) && canRecheck(page, view)) ==> alwaysAccountStepsHaveAccount(\result)
  //@ ensures (inv(page) && canRecheck(page, view)) ==> alwaysBlockedHasReason(\result)
  //@ ensures (inv(page) && canRecheck(page, view)) ==> alwaysCheckOnlyWithTextCodes(\result)
  //@ ensures (inv(page) && canRecheck(page, view)) ==> alwaysCodeStepUsesTextCodes(\result)
  //@ ensures (inv(page) && canRecheck(page, view)) ==> alwaysResendWithoutCheckOnly(\result)
  //@ ensures (inv(page) && canRecheck(page, view)) ==> alwaysBirthdayOnlyOnProfile(\result)
  //@ ensures (inv(page) && canRecheck(page, view)) ==> alwaysDoneNeedsConsent(\result)
  //@ ensures (inv(page) && canRecheck(page, view)) ==> alwaysRequestBelongsToItsStep(\result)
  //@ ensures (inv(page) && canRecheck(page, view)) ==> stepCodeRequestNeedsPassedCheck(page, "recheck", \result)
  //@ ensures (inv(page) && canRecheck(page, view)) ==> stepCheckSpentAfterCodeStart(page, "recheck", \result)
  //@ ensures (inv(page) && canRecheck(page, view)) ==> stepJoinAnswerClearsBirthday(page, "recheck", \result)
  //@ ensures (inv(page) && canRecheck(page, view)) ==> stepFormClearedWhenAccountLeaves(page, \result)
  //@ ensures (inv(page) && canRecheck(page, view)) ==> stepSignInKeepsFormValues(page, "recheck", \result)
  //@ ensures (inv(page) && canRecheck(page, view)) ==> stepDoneFollowsSavedProfile(page, "recheck", \result)
  //@ ensures (inv(page) && canRecheck(page, view)) ==> stepOneRequestAtATime(page, \result)
  const local_6: JoinPage = routed(view, page, page.inviteOnly);
  return { ...local_6, notice: signedInResult(view.result) || page.notice === "AccountChanged" ? page.notice : (view.result === "SignedOut" ? "SessionEnded" : "ApiUnreachable") };
}

/** Story: Confirm my details and join / The page sends the profile only with a name, a real birthday that is not after today and the text consent ticked (spec/browserJoin.md) @throws {never} */
//@ pure
export function profileComplete(form: ProfileForm): boolean {
  return form.nameGiven && authorizationPages_birthdateAccepted(form.birthday, form.today) && form.consentTicked;
}

/** Story: Confirm my details and join / The page sends the profile only with a name, a real birthday that is not after today and the text consent ticked (spec/browserJoin.md) @throws {never} */
//@ pure
export function canEditProfile(page: JoinPage): boolean {
  return page.screen === "Profile" && page.pending === "Idle";
}

/** Story: Confirm my details and join / The page sends the profile only with a name, a real birthday that is not after today and the text consent ticked (spec/browserJoin.md) @throws {never} */
//@ pure
export function editProfile(page: JoinPage, birthdayGiven: boolean): JoinPage {
  //@ ensures (inv(page) && canEditProfile(page)) ==> alwaysAddressCleanAfterOpening(\result)
  //@ ensures (inv(page) && canEditProfile(page)) ==> alwaysPhoneStepsHaveNoAccount(\result)
  //@ ensures (inv(page) && canEditProfile(page)) ==> alwaysAccountStepsHaveAccount(\result)
  //@ ensures (inv(page) && canEditProfile(page)) ==> alwaysBlockedHasReason(\result)
  //@ ensures (inv(page) && canEditProfile(page)) ==> alwaysCheckOnlyWithTextCodes(\result)
  //@ ensures (inv(page) && canEditProfile(page)) ==> alwaysCodeStepUsesTextCodes(\result)
  //@ ensures (inv(page) && canEditProfile(page)) ==> alwaysResendWithoutCheckOnly(\result)
  //@ ensures (inv(page) && canEditProfile(page)) ==> alwaysBirthdayOnlyOnProfile(\result)
  //@ ensures (inv(page) && canEditProfile(page)) ==> alwaysDoneNeedsConsent(\result)
  //@ ensures (inv(page) && canEditProfile(page)) ==> alwaysRequestBelongsToItsStep(\result)
  //@ ensures (inv(page) && canEditProfile(page)) ==> stepCodeRequestNeedsPassedCheck(page, "editProfile", \result)
  //@ ensures (inv(page) && canEditProfile(page)) ==> stepCheckSpentAfterCodeStart(page, "editProfile", \result)
  //@ ensures (inv(page) && canEditProfile(page)) ==> stepJoinAnswerClearsBirthday(page, "editProfile", \result)
  //@ ensures (inv(page) && canEditProfile(page)) ==> stepFormClearedWhenAccountLeaves(page, \result)
  //@ ensures (inv(page) && canEditProfile(page)) ==> stepSignInKeepsFormValues(page, "editProfile", \result)
  //@ ensures (inv(page) && canEditProfile(page)) ==> stepDoneFollowsSavedProfile(page, "editProfile", \result)
  //@ ensures (inv(page) && canEditProfile(page)) ==> stepOneRequestAtATime(page, \result)
  return { ...page, formHasValues: true, birthdayGiven: birthdayGiven };
}

/** Story: Confirm my details and join / The page sends the profile only with a name, a real birthday that is not after today and the text consent ticked (spec/browserJoin.md) @throws {never} */
//@ pure
export function canSubmitProfile(page: JoinPage): boolean {
  return page.screen === "Profile" && page.pending === "Idle";
}

/** Story: Confirm my details and join / The page sends the profile only with a name, a real birthday that is not after today and the text consent ticked (spec/browserJoin.md) @throws {never} */
//@ pure
export function submitProfile(page: JoinPage, form: ProfileForm): JoinPage {
  //@ ensures (inv(page) && canSubmitProfile(page)) ==> alwaysAddressCleanAfterOpening(\result)
  //@ ensures (inv(page) && canSubmitProfile(page)) ==> alwaysPhoneStepsHaveNoAccount(\result)
  //@ ensures (inv(page) && canSubmitProfile(page)) ==> alwaysAccountStepsHaveAccount(\result)
  //@ ensures (inv(page) && canSubmitProfile(page)) ==> alwaysBlockedHasReason(\result)
  //@ ensures (inv(page) && canSubmitProfile(page)) ==> alwaysCheckOnlyWithTextCodes(\result)
  //@ ensures (inv(page) && canSubmitProfile(page)) ==> alwaysCodeStepUsesTextCodes(\result)
  //@ ensures (inv(page) && canSubmitProfile(page)) ==> alwaysResendWithoutCheckOnly(\result)
  //@ ensures (inv(page) && canSubmitProfile(page)) ==> alwaysBirthdayOnlyOnProfile(\result)
  //@ ensures (inv(page) && canSubmitProfile(page)) ==> alwaysDoneNeedsConsent(\result)
  //@ ensures (inv(page) && canSubmitProfile(page)) ==> alwaysRequestBelongsToItsStep(\result)
  //@ ensures (inv(page) && canSubmitProfile(page)) ==> stepCodeRequestNeedsPassedCheck(page, "submitProfile", \result)
  //@ ensures (inv(page) && canSubmitProfile(page)) ==> stepCheckSpentAfterCodeStart(page, "submitProfile", \result)
  //@ ensures (inv(page) && canSubmitProfile(page)) ==> stepJoinAnswerClearsBirthday(page, "submitProfile", \result)
  //@ ensures (inv(page) && canSubmitProfile(page)) ==> stepFormClearedWhenAccountLeaves(page, \result)
  //@ ensures (inv(page) && canSubmitProfile(page)) ==> stepSignInKeepsFormValues(page, "submitProfile", \result)
  //@ ensures (inv(page) && canSubmitProfile(page)) ==> stepDoneFollowsSavedProfile(page, "submitProfile", \result)
  //@ ensures (inv(page) && canSubmitProfile(page)) ==> stepOneRequestAtATime(page, \result)
  return profileComplete(form) ? ({ ...page, pending: "SavingProfile", consented: true, formError: "NoError" } as JoinPage) : (form.nameGiven && form.consentTicked ? ({ ...page, formError: "InvalidBirthdate" } as JoinPage) : ({ ...page, formError: "ProfileIncomplete" } as JoinPage));
}

/** Story: Confirm my details and join / The page sends the profile only with a name, a real birthday that is not after today and the text consent ticked (spec/browserJoin.md) @throws {never} */
//@ pure
export function lawProfileNeedsConsent(form: ProfileForm): boolean {
  //@ ensures \result === true
  return !profileComplete(form) || form.consentTicked;
}

/** Story: Confirm my details and join / The page sends the profile only with a name, a real birthday that is not after today and the text consent ticked (spec/browserJoin.md) @throws {never} */
//@ pure
export function lawProfileNeedsRealPastBirthday(form: ProfileForm): boolean {
  //@ ensures \result === true
  return !profileComplete(form) || (authorizationPages_calendarDateExists(form.birthday) && !authorizationPages_dateBefore(form.today, form.birthday));
}

/** Story: Confirm my details and join / The page sends the profile only with a name, a real birthday that is not after today and the text consent ticked (spec/browserJoin.md) @throws {never} */
//@ pure
export function lawYoungBirthdayReachesServer(form: ProfileForm): boolean {
  //@ ensures \result === true
  return !(form.nameGiven && form.consentTicked && authorizationPages_birthdateAccepted(form.birthday, form.today) && authorizationPages_ageOnDate(form.birthday, form.today) < 18) || profileComplete(form);
}

/** Story: Confirm my details and join / The server answer decides between done, blocked and a new sign-in (spec/browserJoin.md) @throws {never} */
//@ pure
export function joinRefusal(joinAnswer: JoinOutcome): BlockReason {
  return joinAnswer === "JoinUnderAge" ? "UnderAge" : (joinAnswer === "JoinInviteOnly" ? "InviteOnly" : (joinAnswer === "JoinReview" ? "InReview" : (joinAnswer === "JoinInvalidInvitation" ? "NotValid" : "NoBlock")));
}

/** Story: Confirm my details and join / The server answer decides between done, blocked and a new sign-in (spec/browserJoin.md) @throws {never} */
//@ pure
export function canAnswerJoin(page: JoinPage): boolean {
  return page.pending === "SavingProfile";
}

/** Story: Confirm my details and join / The server answer decides between done, blocked and a new sign-in (spec/browserJoin.md) @throws {never} */
//@ pure
export function answerJoin(page: JoinPage, joinAnswer: JoinOutcome): JoinPage {
  //@ ensures (inv(page) && canAnswerJoin(page)) ==> alwaysAddressCleanAfterOpening(\result)
  //@ ensures (inv(page) && canAnswerJoin(page)) ==> alwaysPhoneStepsHaveNoAccount(\result)
  //@ ensures (inv(page) && canAnswerJoin(page)) ==> alwaysAccountStepsHaveAccount(\result)
  //@ ensures (inv(page) && canAnswerJoin(page)) ==> alwaysBlockedHasReason(\result)
  //@ ensures (inv(page) && canAnswerJoin(page)) ==> alwaysCheckOnlyWithTextCodes(\result)
  //@ ensures (inv(page) && canAnswerJoin(page)) ==> alwaysCodeStepUsesTextCodes(\result)
  //@ ensures (inv(page) && canAnswerJoin(page)) ==> alwaysResendWithoutCheckOnly(\result)
  //@ ensures (inv(page) && canAnswerJoin(page)) ==> alwaysBirthdayOnlyOnProfile(\result)
  //@ ensures (inv(page) && canAnswerJoin(page)) ==> alwaysDoneNeedsConsent(\result)
  //@ ensures (inv(page) && canAnswerJoin(page)) ==> alwaysRequestBelongsToItsStep(\result)
  //@ ensures (inv(page) && canAnswerJoin(page)) ==> stepCodeRequestNeedsPassedCheck(page, "answerJoin", \result)
  //@ ensures (inv(page) && canAnswerJoin(page)) ==> stepCheckSpentAfterCodeStart(page, "answerJoin", \result)
  //@ ensures (inv(page) && canAnswerJoin(page)) ==> stepJoinAnswerClearsBirthday(page, "answerJoin", \result)
  //@ ensures (inv(page) && canAnswerJoin(page)) ==> stepFormClearedWhenAccountLeaves(page, \result)
  //@ ensures (inv(page) && canAnswerJoin(page)) ==> stepSignInKeepsFormValues(page, "answerJoin", \result)
  //@ ensures (inv(page) && canAnswerJoin(page)) ==> stepDoneFollowsSavedProfile(page, "answerJoin", \result)
  //@ ensures (inv(page) && canAnswerJoin(page)) ==> stepOneRequestAtATime(page, \result)
  const local_7: JoinPage = { ...page, pending: "Idle" };
  const local_8: JoinPage = { ...local_7, birthdayGiven: false };
  const local_9: BlockReason = joinRefusal(joinAnswer);
  return joinAnswer === "JoinedOk" ? ({ ...local_8, screen: "Done", notice: "NoNotice" } as JoinPage) : (local_9 !== "NoBlock" ? ({ ...local_8, screen: "Blocked", reason: local_9 } as JoinPage) : (joinAnswer === "JoinInvalidBirthdate" ? ({ ...local_8, formError: "InvalidBirthdate" } as JoinPage) : (joinAnswer === "JoinAccountChanged" ? ({ ...local_8, screen: "Checking", account: 0, formHasValues: false, consented: false, notice: "AccountChanged", formError: "NoError" } as JoinPage) : (joinAnswer === "JoinUnauthorized" ? ({ ...local_8, screen: "Phone", account: 0, formHasValues: false, consented: false, notice: "SessionEnded", formError: "NoError" } as JoinPage) : ({ ...local_7, formError: "RequestFailed" } as JoinPage)))));
}

/** Story: Confirm my details and join / The server answer decides between done, blocked and a new sign-in (spec/browserJoin.md) @throws {never} */
//@ pure
export function birthdateErrorShown(page: JoinPage): boolean {
  return page.screen === "Profile" && page.formError === "InvalidBirthdate";
}

/** Story: Confirm my details and join / The server answer decides between done, blocked and a new sign-in (spec/browserJoin.md) @throws {never} */
//@ pure
export function stepJoinAnswerClearsBirthday(before: JoinPage, via: string, after: JoinPage): boolean {
  return !(via === "answerJoin" && after.formError !== "RequestFailed") || !after.birthdayGiven;
}

/** Story: Confirm my details and join / The server answer decides between done, blocked and a new sign-in (spec/browserJoin.md) @throws {never} */
//@ pure
export function alwaysBirthdayOnlyOnProfile(page: JoinPage): boolean {
  return !page.birthdayGiven || (page.screen === "Profile" && page.formHasValues);
}

/** Story: Confirm my details and join / The server answer decides between done, blocked and a new sign-in (spec/browserJoin.md) @throws {never} */
//@ pure
export function lawRefusedBirthdateKeepsOwnedProfile(page: JoinPage): boolean {
  //@ ensures \result === true
  const local_10: JoinPage = answerJoin(page, "JoinInvalidBirthdate");
  return !(page.screen === "Profile" && canAnswerJoin(page)) || (canSubmitProfile(local_10) && birthdateErrorShown(local_10) && !local_10.birthdayGiven && local_10.account === page.account && local_10.formHasValues === page.formHasValues && local_10.consented === page.consented);
}

/** Story: Confirm my details and join / The server answer decides between done, blocked and a new sign-in (spec/browserJoin.md) @throws {never} */
//@ pure
export function lawFailedSaveKeepsOwnedProfile(page: JoinPage): boolean {
  //@ ensures \result === true
  const local_11: JoinPage = answerJoin(page, "JoinFailed");
  return !(page.screen === "Profile" && canAnswerJoin(page)) || (canSubmitProfile(local_11) && local_11.account === page.account && local_11.birthdayGiven === page.birthdayGiven && local_11.formHasValues === page.formHasValues && local_11.consented === page.consented);
}

/** Story: Confirm my details and join / A Career invitation stays in memory until the verified account agrees to join (spec/browserJoin.md) @throws {never} */
//@ pure
export function browserInvitationMayBind(careerApp: boolean, verifiedView: boolean): boolean {
  return careerApp && verifiedView;
}

/** Story: Confirm my details and join / A Career invitation stays in memory until the verified account agrees to join (spec/browserJoin.md) @throws {never} */
//@ pure
export function browserInvitationMaySubmit(boundAccount: boolean, addressClean: boolean, consented: boolean): boolean {
  return boundAccount && addressClean && consented;
}

/** Story: Confirm my details and join / A Career invitation stays in memory until the verified account agrees to join (spec/browserJoin.md) @throws {never} */
//@ pure
export function browserInvitationKeepsAccount(beforeAccount: number, afterAccount: number): boolean {
  return beforeAccount === 0 || beforeAccount === afterAccount;
}

/** Story: Confirm my details and join / A Career invitation stays in memory until the verified account agrees to join (spec/browserJoin.md) @throws {never} */
//@ pure
export function browserInvitationMayRetry(joinAnswer: JoinOutcome): boolean {
  return joinAnswer === "JoinFailed" || joinAnswer === "JoinInvalidBirthdate";
}

/** Story: Confirm my details and join / A Career invitation stays in memory until the verified account agrees to join (spec/browserJoin.md) @throws {never} */
//@ pure
export function lawBrowserInvitationNeedsCleanConsentedAccount(page: JoinPage, form: ProfileForm, boundAccount: boolean): boolean {
  //@ ensures \result === true
  const local_12: JoinPage = submitProfile(page, form);
  return !(canSubmitProfile(page) && canAnswerJoin(local_12) && browserInvitationMaySubmit(boundAccount, local_12.addressClean, local_12.consented)) || (boundAccount && page.addressClean && profileComplete(form) && local_12.consented);
}

/** Story: Confirm my details and join / A Career invitation stays in memory until the verified account agrees to join (spec/browserJoin.md) @throws {never} */
//@ pure
export function lawBrowserInvitationKeptOnlyForRetry(joinAnswer: JoinOutcome): boolean {
  //@ ensures \result === true
  return !browserInvitationMayRetry(joinAnswer) || (joinRefusal(joinAnswer) === "NoBlock" && answerJoin(initial, joinAnswer).screen === initial.screen);
}

/** Story: Confirm my details and join / A Career invitation stays in memory until the verified account agrees to join (spec/browserJoin.md) @throws {never} */
//@ pure
export function lawBrowserInvitationCannotRideAnotherAccount(beforeAccount: number, afterAccount: number): boolean {
  //@ ensures \result === true
  return !(beforeAccount > 0 && beforeAccount !== afterAccount) || !browserInvitationKeepsAccount(beforeAccount, afterAccount);
}

/** Story: Confirm my details and join / Profile values never pass from one account to another (spec/browserJoin.md) @throws {never} */
//@ pure
export function stepFormClearedWhenAccountLeaves(before: JoinPage, after: JoinPage): boolean {
  return !(before.account > 0 && after.account !== before.account) || !after.formHasValues;
}

/** Story: Confirm my details and join / Profile values never pass from one account to another (spec/browserJoin.md) @throws {never} */
//@ pure
export function stepSignInKeepsFormValues(before: JoinPage, via: string, after: JoinPage): boolean {
  return !(before.account === 0 && (via === "changeNumber" || via === "resendCode" || via === "answerVerify" || via === "recheck")) || after.formHasValues === before.formHasValues;
}

/** Story: Confirm my details and join / Profile values never pass from one account to another (spec/browserJoin.md) @throws {never} */
//@ pure
export function cloudJoinPrefillCanRead(eligible: boolean, receiptMatches: boolean, sessionMatches: boolean, asOf: number, expiresAt: number): boolean {
  return eligible && receiptMatches && sessionMatches && asOf < expiresAt;
}

/** Story: Confirm my details and join / Profile values never pass from one account to another (spec/browserJoin.md) @throws {never} */
//@ pure
export function lawCloudPrefillNeedsOwnLiveHandoff(eligible: boolean, receiptMatches: boolean, sessionMatches: boolean, asOf: number, expiresAt: number): boolean {
  //@ ensures \result === true
  return !(!receiptMatches || !sessionMatches || asOf >= expiresAt) || !cloudJoinPrefillCanRead(eligible, receiptMatches, sessionMatches, asOf, expiresAt);
}

/** Story: Confirm my details and join / Profile values never pass from one account to another (spec/browserJoin.md) @throws {never} */
//@ pure
export function browserPrefillMayPresentReceipt(fromAgent: boolean, linkName: boolean, linkInvitation: boolean): boolean {
  return !(fromAgent || linkName || linkInvitation);
}

/** Story: Confirm my details and join / Profile values never pass from one account to another (spec/browserJoin.md) @throws {never} */
//@ pure
export function lawInvitationLinkDoesNotPresentPriorPrefillReceipt(fromAgent: boolean, linkName: boolean): boolean {
  //@ ensures \result === true
  return !browserPrefillMayPresentReceipt(fromAgent, linkName, true);
}

/** Story: Confirm my details and join / Profile values never pass from one account to another (spec/browserJoin.md) @throws {never} */
//@ pure
export function canRestoreCloudPrefill(page: JoinPage, view: SessionView): boolean {
  return page.screen === "Loading" && view.result === "MayJoin" && sessionConsistent(view) && !page.formHasValues && !page.viaAgent;
}

/** Story: Confirm my details and join / Profile values never pass from one account to another (spec/browserJoin.md) @throws {never} */
//@ pure
export function lawCloudPrefillKeepsFreshFields(page: JoinPage, view: SessionView): boolean {
  //@ ensures \result === true
  return !(page.formHasValues || page.viaAgent) || !canRestoreCloudPrefill(page, view);
}

/** Story: Confirm my details and join / Profile values never pass from one account to another (spec/browserJoin.md) @throws {never} */
//@ pure
export function restoreCloudPrefill(page: JoinPage, view: SessionView, fromAgent: boolean, hasFields: boolean): JoinPage {
  //@ ensures (inv(page) && canRestoreCloudPrefill(page, view)) ==> alwaysAddressCleanAfterOpening(\result)
  //@ ensures (inv(page) && canRestoreCloudPrefill(page, view)) ==> alwaysPhoneStepsHaveNoAccount(\result)
  //@ ensures (inv(page) && canRestoreCloudPrefill(page, view)) ==> alwaysAccountStepsHaveAccount(\result)
  //@ ensures (inv(page) && canRestoreCloudPrefill(page, view)) ==> alwaysBlockedHasReason(\result)
  //@ ensures (inv(page) && canRestoreCloudPrefill(page, view)) ==> alwaysCheckOnlyWithTextCodes(\result)
  //@ ensures (inv(page) && canRestoreCloudPrefill(page, view)) ==> alwaysCodeStepUsesTextCodes(\result)
  //@ ensures (inv(page) && canRestoreCloudPrefill(page, view)) ==> alwaysResendWithoutCheckOnly(\result)
  //@ ensures (inv(page) && canRestoreCloudPrefill(page, view)) ==> alwaysBirthdayOnlyOnProfile(\result)
  //@ ensures (inv(page) && canRestoreCloudPrefill(page, view)) ==> alwaysDoneNeedsConsent(\result)
  //@ ensures (inv(page) && canRestoreCloudPrefill(page, view)) ==> alwaysRequestBelongsToItsStep(\result)
  //@ ensures (inv(page) && canRestoreCloudPrefill(page, view)) ==> stepCodeRequestNeedsPassedCheck(page, "restoreCloudPrefill", \result)
  //@ ensures (inv(page) && canRestoreCloudPrefill(page, view)) ==> stepCheckSpentAfterCodeStart(page, "restoreCloudPrefill", \result)
  //@ ensures (inv(page) && canRestoreCloudPrefill(page, view)) ==> stepJoinAnswerClearsBirthday(page, "restoreCloudPrefill", \result)
  //@ ensures (inv(page) && canRestoreCloudPrefill(page, view)) ==> stepFormClearedWhenAccountLeaves(page, \result)
  //@ ensures (inv(page) && canRestoreCloudPrefill(page, view)) ==> stepSignInKeepsFormValues(page, "restoreCloudPrefill", \result)
  //@ ensures (inv(page) && canRestoreCloudPrefill(page, view)) ==> stepDoneFollowsSavedProfile(page, "restoreCloudPrefill", \result)
  //@ ensures (inv(page) && canRestoreCloudPrefill(page, view)) ==> stepOneRequestAtATime(page, \result)
  return { ...page, viaAgent: fromAgent, formHasValues: hasFields, birthdayGiven: false, consented: false };
}

/** Story: Confirm my details and join / The done step comes only from a saved profile with consent (spec/browserJoin.md) @throws {never} */
//@ pure
export function agentReturnShown(page: JoinPage): boolean {
  return page.screen === "Done" && page.viaAgent;
}

/** Story: Confirm my details and join / The done step comes only from a saved profile with consent (spec/browserJoin.md) @throws {never} */
//@ pure
export function alwaysDoneNeedsConsent(page: JoinPage): boolean {
  return !(page.screen === "Done") || (page.consented && page.account > 0 && page.notice === "NoNotice");
}

/** Story: Confirm my details and join / The done step comes only from a saved profile with consent (spec/browserJoin.md) @throws {never} */
//@ pure
export function stepDoneFollowsSavedProfile(before: JoinPage, via: string, after: JoinPage): boolean {
  return !(after.screen === "Done" && before.screen !== "Done") || (via === "answerJoin" && before.pending === "SavingProfile");
}

/** Story: Send each form only once / A form that waits for an answer refuses a second submit (spec/browserJoin.md) @throws {never} */
//@ pure
export function formBusy(page: JoinPage): boolean {
  return page.pending !== "Idle";
}

/** Story: Send each form only once / A form that waits for an answer refuses a second submit (spec/browserJoin.md) @throws {never} */
//@ pure
export function lawSavingProfilePreventsEditsAndSubmissions(page: JoinPage): boolean {
  //@ ensures \result === true
  return !(page.pending === "SavingProfile") || (!canEditProfile(page) && !canSubmitProfile(page));
}

/** Story: Send each form only once / A form that waits for an answer refuses a second submit (spec/browserJoin.md) @throws {never} */
//@ pure
export function stepOneRequestAtATime(before: JoinPage, after: JoinPage): boolean {
  return !(after.pending !== "Idle" && after.pending !== before.pending) || before.pending === "Idle";
}

/** Story: Send each form only once / A form that waits for an answer refuses a second submit (spec/browserJoin.md) @throws {never} */
//@ pure
export function alwaysRequestBelongsToItsStep(page: JoinPage): boolean {
  return (!(page.pending === "StartingCode") || (page.screen === "Phone" && page.auth === "OtpMode")) && (!(page.pending === "OpeningCloud") || (page.screen === "Phone" && page.auth === "CloudMode")) && (!(page.pending === "VerifyingCode" || page.pending === "ResendingCode") || (page.screen === "Code" && page.auth === "OtpMode")) && (!(page.pending === "SavingProfile") || (page.screen === "Profile" && page.consented));
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesJoined(page: JoinPage): boolean {
  return page.screen === "Done";
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesJoinedFromAgent(page: JoinPage): boolean {
  return agentReturnShown(page);
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesJoinedWithoutAgentLine(page: JoinPage): boolean {
  return page.screen === "Done" && !page.viaAgent;
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesAlreadyMember(page: JoinPage): boolean {
  return page.screen === "Member";
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesUnderAge(page: JoinPage): boolean {
  return page.screen === "Blocked" && page.reason === "UnderAge";
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesInviteOnly(page: JoinPage): boolean {
  return page.screen === "Blocked" && page.reason === "InviteOnly";
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesInReview(page: JoinPage): boolean {
  return page.screen === "Blocked" && page.reason === "InReview";
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesNotValid(page: JoinPage): boolean {
  return page.screen === "Blocked" && page.reason === "NotValid";
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesOtherReason(page: JoinPage): boolean {
  return page.screen === "Blocked" && page.reason === "OtherReason";
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesCheckRejected(page: JoinPage): boolean {
  return page.screen === "Phone" && page.formError === "CheckRejected";
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesCodeFormat(page: JoinPage): boolean {
  return page.formError === "CodeFormat";
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesProfileIncomplete(page: JoinPage): boolean {
  return page.formError === "ProfileIncomplete";
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesInvalidBirthdate(page: JoinPage): boolean {
  return birthdateErrorShown(page);
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesBirthdayTyped(page: JoinPage): boolean {
  return page.birthdayGiven;
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesRequestFailed(page: JoinPage): boolean {
  return page.formError === "RequestFailed";
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesLeftForCloud(page: JoinPage): boolean {
  return page.screen === "LeftForCloud";
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesCloudUnavailable(page: JoinPage): boolean {
  return page.formError === "CloudUnavailable";
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesApiUnreachable(page: JoinPage): boolean {
  return page.notice === "ApiUnreachable";
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesSessionEnded(page: JoinPage): boolean {
  return page.screen === "Phone" && page.notice === "SessionEnded";
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesAccountChanged(page: JoinPage): boolean {
  return page.screen !== "Checking" && page.notice === "AccountChanged";
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesInvalidPhone(page: JoinPage): boolean {
  return page.formError === "InvalidPhone";
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesCheckPending(page: JoinPage): boolean {
  return page.formError === "CheckPending";
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesCheckFailed(page: JoinPage): boolean {
  return page.formError === "CheckFailed";
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesCheckAgain(page: JoinPage): boolean {
  return page.screen === "Phone" && page.formError === "CheckAgain";
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesRateLimited(page: JoinPage): boolean {
  return page.formError === "RateLimited";
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesInvalidCode(page: JoinPage): boolean {
  return page.formError === "InvalidCode";
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesNewCodeSent(page: JoinPage): boolean {
  return page.formError === "NewCodeSent";
}

/** Story: Reach every outcome / A person can join, find they are in, be blocked, leave for cloud sign-in or see each error (spec/browserJoin.md) @throws {never} */
//@ pure
export function sometimesPrefilledProfile(page: JoinPage): boolean {
  return page.screen === "Profile" && page.formHasValues;
}

function adapter_field_browserJoin(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: JoinPage, event: Event): boolean {
  if (event.type === "openPage") return canOpenPage(current);
  if (event.type === "loaded") return canLoaded(current, event.view);
  if (event.type === "readAuthMode") return canReadAuthMode(current);
  if (event.type === "settleCheck") return canSettleCheck(current);
  if (event.type === "expireCheck") return canExpireCheck(current);
  if (event.type === "submitPhone") return canSubmitPhone(current);
  if (event.type === "answerCodeStart") return canAnswerCodeStart(current);
  if (event.type === "submitCode") return canSubmitCode(current);
  if (event.type === "answerVerify") return canAnswerVerify(current);
  if (event.type === "resendCode") return canResendCode(current);
  if (event.type === "answerResend") return canAnswerResend(current);
  if (event.type === "changeNumber") return canChangeNumber(current);
  if (event.type === "continueWithPhone") return canContinueWithPhone(current);
  if (event.type === "answerCloudStart") return canAnswerCloudStart(current);
  if (event.type === "recheck") return canRecheck(current, event.view);
  if (event.type === "editProfile") return canEditProfile(current);
  if (event.type === "submitProfile") return canSubmitProfile(current);
  if (event.type === "answerJoin") return canAnswerJoin(current);
  if (event.type === "restoreCloudPrefill") return canRestoreCloudPrefill(current, event.view);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: JoinPage, event: Event): JoinPage {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "openPage") return canOpenPage(current) ? openPage(current, event.viaAgent, event.fragmentName) : current;
  if (event.type === "loaded") return canLoaded(current, event.view) ? loaded(current, event.view, event.appUnreachable, event.inviteOnly) : current;
  if (event.type === "readAuthMode") return canReadAuthMode(current) ? readAuthMode(current, event.lookup, event.checkOn) : current;
  if (event.type === "settleCheck") return canSettleCheck(current) ? settleCheck(current, event.passed) : current;
  if (event.type === "expireCheck") return canExpireCheck(current) ? expireCheck(current) : current;
  if (event.type === "submitPhone") return canSubmitPhone(current) ? submitPhone(current, event.phoneValid) : current;
  if (event.type === "answerCodeStart") return canAnswerCodeStart(current) ? answerCodeStart(current, event.started) : current;
  if (event.type === "submitCode") return canSubmitCode(current) ? submitCode(current, event.codeDigitCount) : current;
  if (event.type === "answerVerify") return canAnswerVerify(current) ? answerVerify(current, event.verifyAnswer) : current;
  if (event.type === "resendCode") return canResendCode(current) ? resendCode(current) : current;
  if (event.type === "answerResend") return canAnswerResend(current) ? answerResend(current, event.resent) : current;
  if (event.type === "changeNumber") return canChangeNumber(current) ? changeNumber(current) : current;
  if (event.type === "continueWithPhone") return canContinueWithPhone(current) ? continueWithPhone(current) : current;
  if (event.type === "answerCloudStart") return canAnswerCloudStart(current) ? answerCloudStart(current, event.opened) : current;
  if (event.type === "recheck") return canRecheck(current, event.view) ? recheck(current, event.view) : current;
  if (event.type === "editProfile") return canEditProfile(current) ? editProfile(current, event.birthdayGiven) : current;
  if (event.type === "submitProfile") return canSubmitProfile(current) ? submitProfile(current, event.form) : current;
  if (event.type === "answerJoin") return canAnswerJoin(current) ? answerJoin(current, event.joinAnswer) : current;
  if (event.type === "restoreCloudPrefill") return canRestoreCloudPrefill(current, event.view) ? restoreCloudPrefill(current, event.view, event.fromAgent, event.hasFields) : current;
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
    const parse_SessionView = (v: unknown): SessionView | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const f0_r0 = Object.hasOwn(o0, "result") ? o0["result"] : undefined; const f0_v0 = (f0_r0 === "SignedOut" || f0_r0 === "ReadFailed" || f0_r0 === "MayJoin" || f0_r0 === "AlreadyIn" || f0_r0 === "MayNotJoin") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "account") ? o0["account"] : undefined; const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "reason") ? o0["reason"] : undefined; const f0_v2 = (f0_r2 === "NoBlock" || f0_r2 === "UnderAge" || f0_r2 === "InviteOnly" || f0_r2 === "InReview" || f0_r2 === "NotValid" || f0_r2 === "OtherReason") ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; return { result: f0_v0, account: f0_v1, reason: f0_v2 }; };
    const parse_authorizationPages_CalendarDate = (v: unknown): authorizationPages_CalendarDate | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const f0_r0 = Object.hasOwn(o0, "year") ? o0["year"] : undefined; const f0_v0 = typeof f0_r0 === "number" && Number.isSafeInteger(f0_r0) ? f0_r0 + 0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "month") ? o0["month"] : undefined; const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "day") ? o0["day"] : undefined; const f0_v2 = typeof f0_r2 === "number" && Number.isSafeInteger(f0_r2) ? f0_r2 + 0 : undefined; if (f0_v2 === undefined) return undefined; return { year: f0_v0, month: f0_v1, day: f0_v2 }; };
    const parse_ProfileForm = (v: unknown): ProfileForm | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const f0_r0 = Object.hasOwn(o0, "nameGiven") ? o0["nameGiven"] : undefined; const f0_v0 = typeof f0_r0 === "boolean" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "birthday") ? o0["birthday"] : undefined; const f0_v1 = parse_authorizationPages_CalendarDate(f0_r1); if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "today") ? o0["today"] : undefined; const f0_v2 = parse_authorizationPages_CalendarDate(f0_r2); if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "consentTicked") ? o0["consentTicked"] : undefined; const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; return { nameGiven: f0_v0, birthday: f0_v1, today: f0_v2, consentTicked: f0_v3 }; };
    if (type === "openPage") { const r0 = Object.hasOwn(raw, "viaAgent") ? raw["viaAgent"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "fragmentName") ? raw["fragmentName"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "openPage", viaAgent: p0, fragmentName: p1 }; }
    if (type === "loaded") { const r0 = Object.hasOwn(raw, "view") ? raw["view"] : undefined; const p0 = parse_SessionView(r0); if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "appUnreachable") ? raw["appUnreachable"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "inviteOnly") ? raw["inviteOnly"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "loaded", view: p0, appUnreachable: p1, inviteOnly: p2 }; }
    if (type === "readAuthMode") { const r0 = Object.hasOwn(raw, "lookup") ? raw["lookup"] : undefined; const p0 = (r0 === "LookupFailed" || r0 === "ModeOtp" || r0 === "ModeCloud") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "checkOn") ? raw["checkOn"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "readAuthMode", lookup: p0, checkOn: p1 }; }
    if (type === "settleCheck") { const r0 = Object.hasOwn(raw, "passed") ? raw["passed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "settleCheck", passed: p0 }; }
    if (type === "expireCheck") return { type: "expireCheck" };
    if (type === "submitPhone") { const r0 = Object.hasOwn(raw, "phoneValid") ? raw["phoneValid"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "submitPhone", phoneValid: p0 }; }
    if (type === "answerCodeStart") { const r0 = Object.hasOwn(raw, "started") ? raw["started"] : undefined; const p0 = (r0 === "CodeSent" || r0 === "StartRateLimited" || r0 === "StartCheckRejected" || r0 === "StartFailed") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "answerCodeStart", started: p0 }; }
    if (type === "submitCode") { const r0 = Object.hasOwn(raw, "codeDigitCount") ? raw["codeDigitCount"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; return { type: "submitCode", codeDigitCount: p0 }; }
    if (type === "answerVerify") { const r0 = Object.hasOwn(raw, "verifyAnswer") ? raw["verifyAnswer"] : undefined; const p0 = (r0 === "Verified" || r0 === "WrongCode" || r0 === "VerifyRateLimited" || r0 === "VerifyFailed") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "answerVerify", verifyAnswer: p0 }; }
    if (type === "resendCode") return { type: "resendCode" };
    if (type === "answerResend") { const r0 = Object.hasOwn(raw, "resent") ? raw["resent"] : undefined; const p0 = (r0 === "CodeSent" || r0 === "StartRateLimited" || r0 === "StartCheckRejected" || r0 === "StartFailed") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "answerResend", resent: p0 }; }
    if (type === "changeNumber") return { type: "changeNumber" };
    if (type === "continueWithPhone") return { type: "continueWithPhone" };
    if (type === "answerCloudStart") { const r0 = Object.hasOwn(raw, "opened") ? raw["opened"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "answerCloudStart", opened: p0 }; }
    if (type === "recheck") { const r0 = Object.hasOwn(raw, "view") ? raw["view"] : undefined; const p0 = parse_SessionView(r0); if (p0 === undefined) return undefined; return { type: "recheck", view: p0 }; }
    if (type === "editProfile") { const r0 = Object.hasOwn(raw, "birthdayGiven") ? raw["birthdayGiven"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "editProfile", birthdayGiven: p0 }; }
    if (type === "submitProfile") { const r0 = Object.hasOwn(raw, "form") ? raw["form"] : undefined; const p0 = parse_ProfileForm(r0); if (p0 === undefined) return undefined; return { type: "submitProfile", form: p0 }; }
    if (type === "answerJoin") { const r0 = Object.hasOwn(raw, "joinAnswer") ? raw["joinAnswer"] : undefined; const p0 = (r0 === "JoinedOk" || r0 === "JoinUnderAge" || r0 === "JoinInviteOnly" || r0 === "JoinReview" || r0 === "JoinAccountChanged" || r0 === "JoinUnauthorized" || r0 === "JoinInvalidInvitation" || r0 === "JoinInvalidBirthdate" || r0 === "JoinFailed") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "answerJoin", joinAnswer: p0 }; }
    if (type === "restoreCloudPrefill") { const r0 = Object.hasOwn(raw, "view") ? raw["view"] : undefined; const p0 = parse_SessionView(r0); if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "fromAgent") ? raw["fromAgent"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "hasFields") ? raw["hasFields"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "restoreCloudPrefill", view: p0, fromAgent: p1, hasFields: p2 }; }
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
export function parseState(x: unknown): JoinPage | undefined {
  try {
    const parse_JoinPage = (v: unknown): JoinPage | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 14) return undefined; const f0_r0 = adapter_field_browserJoin(o0, "screen"); const f0_v0 = (f0_r0 === "Opening" || f0_r0 === "Loading" || f0_r0 === "Phone" || f0_r0 === "Code" || f0_r0 === "Checking" || f0_r0 === "Profile" || f0_r0 === "Member" || f0_r0 === "Blocked" || f0_r0 === "Done" || f0_r0 === "LeftForCloud") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_browserJoin(o0, "auth"); const f0_v1 = (f0_r1 === "AuthPending" || f0_r1 === "OtpMode" || f0_r1 === "CloudMode") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_browserJoin(o0, "check"); const f0_v2 = (f0_r2 === "NoCheck" || f0_r2 === "CheckRunning" || f0_r2 === "CheckPassed" || f0_r2 === "CheckBroken") ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_browserJoin(o0, "pending"); const f0_v3 = (f0_r3 === "Idle" || f0_r3 === "StartingCode" || f0_r3 === "VerifyingCode" || f0_r3 === "ResendingCode" || f0_r3 === "SavingProfile" || f0_r3 === "OpeningCloud") ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_browserJoin(o0, "reason"); const f0_v4 = (f0_r4 === "NoBlock" || f0_r4 === "UnderAge" || f0_r4 === "InviteOnly" || f0_r4 === "InReview" || f0_r4 === "NotValid" || f0_r4 === "OtherReason") ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_browserJoin(o0, "notice"); const f0_v5 = (f0_r5 === "NoNotice" || f0_r5 === "ApiUnreachable" || f0_r5 === "SessionEnded" || f0_r5 === "AccountChanged") ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = adapter_field_browserJoin(o0, "formError"); const f0_v6 = (f0_r6 === "NoError" || f0_r6 === "InvalidPhone" || f0_r6 === "CheckPending" || f0_r6 === "CheckFailed" || f0_r6 === "CheckRejected" || f0_r6 === "CheckAgain" || f0_r6 === "RateLimited" || f0_r6 === "CodeFormat" || f0_r6 === "InvalidCode" || f0_r6 === "NewCodeSent" || f0_r6 === "ProfileIncomplete" || f0_r6 === "InvalidBirthdate" || f0_r6 === "CloudUnavailable" || f0_r6 === "RequestFailed") ? f0_r6 : undefined; if (f0_v6 === undefined) return undefined; const f0_r7 = adapter_field_browserJoin(o0, "account"); const f0_v7 = typeof f0_r7 === "number" && Number.isSafeInteger(f0_r7) ? f0_r7 + 0 : undefined; if (f0_v7 === undefined) return undefined; const f0_r8 = adapter_field_browserJoin(o0, "inviteOnly"); const f0_v8 = typeof f0_r8 === "boolean" ? f0_r8 : undefined; if (f0_v8 === undefined) return undefined; const f0_r9 = adapter_field_browserJoin(o0, "viaAgent"); const f0_v9 = typeof f0_r9 === "boolean" ? f0_r9 : undefined; if (f0_v9 === undefined) return undefined; const f0_r10 = adapter_field_browserJoin(o0, "addressClean"); const f0_v10 = typeof f0_r10 === "boolean" ? f0_r10 : undefined; if (f0_v10 === undefined) return undefined; const f0_r11 = adapter_field_browserJoin(o0, "formHasValues"); const f0_v11 = typeof f0_r11 === "boolean" ? f0_r11 : undefined; if (f0_v11 === undefined) return undefined; const f0_r12 = adapter_field_browserJoin(o0, "birthdayGiven"); const f0_v12 = typeof f0_r12 === "boolean" ? f0_r12 : undefined; if (f0_v12 === undefined) return undefined; const f0_r13 = adapter_field_browserJoin(o0, "consented"); const f0_v13 = typeof f0_r13 === "boolean" ? f0_r13 : undefined; if (f0_v13 === undefined) return undefined; return { screen: f0_v0, auth: f0_v1, check: f0_v2, pending: f0_v3, reason: f0_v4, notice: f0_v5, formError: f0_v6, account: f0_v7, inviteOnly: f0_v8, viaAgent: f0_v9, addressClean: f0_v10, formHasValues: f0_v11, birthdayGiven: f0_v12, consented: f0_v13 }; };
    const parsed: JoinPage | undefined = parse_JoinPage(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): JoinPage {
  //@ ensures inv(\result)
  return initial;
}
