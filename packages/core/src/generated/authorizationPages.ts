// GENERATED from spec/authorizationPages.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: See one clear page at each step of connecting my assistant / The server reply selects the page view (spec/authorizationPages.md) */
export type AuthView = "Opening" | "PhoneView" | "CodeView" | "ConsentView" | "ConsentRetryView" | "CloudView" | "ApprovedView" | "DeclinedView" | "LinkInvalidView" | "TooManyTriesView" | "NotAvailableView" | "PageExpiredView" | "AlreadySignedInView" | "CheckNumberView" | "ConnectAgainView" | "PleaseRetryView" | "SignupUnavailableView" | "SignInUnavailableView" | "NotAllowedView" | "SignupView";
/** Story: See one clear page at each step of connecting my assistant / The server reply selects the page view (spec/authorizationPages.md) */
export type Reply = "ReplyPhone" | "ReplyCode" | "ReplyConsent" | "ReplyConsentRetry" | "ReplyCloud" | "ReplyApproved" | "ReplyDeclined" | "ReplyCheckFailed" | "ReplyPhoneInvalid" | "ReplyTooManyCodes" | "ReplySendUnavailable" | "ReplyCodeRejected" | "ReplyCodeResent" | "ReplyCodeResendRateLimited" | "ReplyCodeResendFailed" | "ReplyLinkInvalid" | "ReplyTooManyTries" | "ReplyNotAvailable" | "ReplyExpired" | "ReplyAlreadySignedIn" | "ReplyCheckNumber" | "ReplyConnectAgain" | "ReplyRetryLater" | "ReplySignInUnavailable" | "ReplyNotAllowed" | "ReplySignupForm" | "ReplySignupRefused" | "ReplySignupUnavailable";
/** Story: See one clear page at each step of connecting my assistant / The server reply selects the page view (spec/authorizationPages.md) */
export type FieldError = "NoFieldError" | "CheckNotPassed" | "PhoneNotValid" | "CodesRateLimited" | "CodeSendFailed" | "CodeNotAccepted" | "CodeResent" | "CodeResendRateLimited" | "CodeResendFailed";
/** Story: See one clear page at each step of connecting my assistant / The server reply selects the page view (spec/authorizationPages.md) */
export type SecurityCheck = "CheckOff" | "CheckWaiting" | "CheckSolved" | "CheckExpired";
/** Story: See one clear page at each step of connecting my assistant / The server reply selects the page view (spec/authorizationPages.md) */
export interface AuthPage { view: AuthView; fieldError: FieldError; securityCheck: SecurityCheck; turnstileOn: boolean; codeSent: boolean; phoneChanged: boolean; consentSeen: boolean; approved: boolean }
/** Story: See one clear page at each step of connecting my assistant / The server reply selects the page view (spec/authorizationPages.md) */
export interface Offers { sendCode: boolean; continueCode: boolean; resendCode: boolean; changeNumber: boolean; allow: boolean; retryAllow: boolean; dontAllow: boolean; cancel: boolean; retryLink: boolean; finishSignup: boolean; backToConsent: boolean }
/** Story: Decide what my assistant can do / The consent page names the client as its claim and lists every scope (spec/authorizationPages.md) */
export type ClientLabel = "ProvidedName" | "UnnamedAssistant" | "NoClientShown";
/** Story: Decide what my assistant can do / The consent page names the client as its claim and lists every scope (spec/authorizationPages.md) */
export interface ConsentParts { client: ClientLabel; claimNote: boolean; returnHost: boolean; scopeList: boolean; unavailableNotice: boolean }
/** Story: Decide what my assistant can do / A new person sees Finish signup as the main action on the consent page (spec/authorizationPages.md) */
export type ConsentPrimary = "PrimaryFinishSignup" | "PrimaryAllow" | "PrimaryTryAgain" | "NoConsentPrimary";
/** Story: Decide what my assistant can do / The signup form shows the draft that the person approved in the agent (spec/authorizationPages.md) */
export interface SignupDraftBinding { client: string; app: string; phone: string; used: boolean; expiresAt: number }
/** Story: Decide what my assistant can do / The signup form shows the draft that the person approved in the agent (spec/authorizationPages.md) */
export interface SignupPrefillRequest { client: string; app: string; phone: string; asOf: number; ageAllowed: boolean }
/** Story: Decide what my assistant can do / The signup form takes the birthday and counts the age on the Clock date (spec/authorizationPages.md) */
export interface CalendarDate { year: number; month: number; day: number }
/** Story: Decide what my assistant can do / Each scope shows as one short sentence, never as its scope name (spec/authorizationPages.md) */
export type Scope = "AppsRead" | "MembershipRead" | "ProfileWrite" | "ProfileRead" | "PhotosUse";
/** Story: Understand a page that stops the connection / Every page shows the brand mark and the legal links (spec/authorizationPages.md) */
export interface PageChrome { brandMark: boolean; legalLinks: boolean }
/** Story: See one clear page at each step of connecting my assistant / The server reply selects the page view (spec/authorizationPages.md) */
export type ConsentViewAuthView = Extract<AuthView, "ConsentView" | "ConsentRetryView">;
/** Story: See one clear page at each step of connecting my assistant / The server reply selects the page view (spec/authorizationPages.md) */
export type MessageViewAuthView = Extract<AuthView, "LinkInvalidView" | "TooManyTriesView" | "NotAvailableView" | "PageExpiredView" | "AlreadySignedInView" | "CheckNumberView" | "ConnectAgainView" | "PleaseRetryView" | "SignupUnavailableView" | "SignInUnavailableView" | "NotAllowedView">;
/** Story: See one clear page at each step of connecting my assistant / The server reply selects the page view (spec/authorizationPages.md) */
export type FinalAuthView = Extract<AuthView, "ApprovedView" | "DeclinedView" | "LinkInvalidView" | "TooManyTriesView" | "NotAvailableView" | "PageExpiredView" | "AlreadySignedInView" | "CheckNumberView" | "ConnectAgainView" | "SignupUnavailableView" | "SignInUnavailableView" | "NotAllowedView">;
/** Story: See one clear page at each step of connecting my assistant / The server reply selects the page view (spec/authorizationPages.md) */
export type RendersPageAuthView = Extract<AuthView, "PhoneView" | "CodeView" | "ConsentView" | "ConsentRetryView" | "LinkInvalidView" | "TooManyTriesView" | "NotAvailableView" | "PageExpiredView" | "AlreadySignedInView" | "CheckNumberView" | "ConnectAgainView" | "PleaseRetryView" | "SignupUnavailableView" | "SignInUnavailableView" | "NotAllowedView" | "SignupView">;
/** Story: See one clear page at each step of connecting my assistant / The server reply selects the page view (spec/authorizationPages.md) */
export type ShowsPhoneFieldAuthView = Extract<AuthView, "PhoneView">;
/** Story: See one clear page at each step of connecting my assistant / The server reply selects the page view (spec/authorizationPages.md) */
export type ShowsCodeFieldAuthView = Extract<AuthView, "CodeView">;
/** Story: See one clear page at each step of connecting my assistant / Opening the connection link shows sign-in, consent, Cloud sign-in or a message (spec/authorizationPages.md) */
export type OpenReplyReply = Extract<Reply, "ReplyPhone" | "ReplyConsent" | "ReplyCloud" | "ReplyLinkInvalid" | "ReplyTooManyTries" | "ReplyNotAvailable" | "ReplyRetryLater" | "ReplySignInUnavailable">;
/** Story: See one clear page at each step of connecting my assistant / The return from Cloud sign-in and the retry link resume the same request (spec/authorizationPages.md) */
export type CloudReturnReplyReply = Extract<Reply, "ReplyConsent" | "ReplyLinkInvalid" | "ReplyExpired" | "ReplyConnectAgain" | "ReplyRetryLater">;
/** Story: Prove my phone on this page / The phone page sends a code or tells why it did not (spec/authorizationPages.md) */
export type PhoneFieldReplyReply = Extract<Reply, "ReplyCheckFailed" | "ReplyPhoneInvalid" | "ReplyTooManyCodes" | "ReplySendUnavailable">;
/** Story: Prove my phone on this page / The phone page sends a code or tells why it did not (spec/authorizationPages.md) */
export type PhoneReplyReply = Extract<Reply, "ReplyCode" | "ReplyCheckFailed" | "ReplyPhoneInvalid" | "ReplyTooManyCodes" | "ReplySendUnavailable" | "ReplyNotAvailable" | "ReplyExpired" | "ReplyAlreadySignedIn" | "ReplyNotAllowed">;
/** Story: Prove my phone on this page / The code page appears only after this request sent a code (spec/authorizationPages.md) */
export type CodeReplyReply = Extract<Reply, "ReplyConsent" | "ReplyCodeRejected" | "ReplyNotAvailable" | "ReplyExpired" | "ReplyCheckNumber" | "ReplyNotAllowed">;
/** Story: Prove my phone on this page / The code page appears only after this request sent a code (spec/authorizationPages.md) */
export type CodeResendReplyReply = Extract<Reply, "ReplyCodeResent" | "ReplyCodeResendRateLimited" | "ReplyCodeResendFailed" | "ReplyNotAvailable" | "ReplyExpired" | "ReplyNotAllowed">;
/** Story: Prove my phone on this page / The code page appears only after this request sent a code (spec/authorizationPages.md) */
export type ChangePhoneReplyReply = Extract<Reply, "ReplyPhone" | "ReplyNotAvailable" | "ReplyExpired" | "ReplyNotAllowed">;
/** Story: Decide what my assistant can do / The signup page is a step of the same request (spec/authorizationPages.md) */
export type SignupOpenReplyReply = Extract<Reply, "ReplyNotAvailable" | "ReplyExpired" | "ReplyNotAllowed" | "ReplySignupForm" | "ReplySignupUnavailable">;
/** Story: Decide what my assistant can do / The signup page is a step of the same request (spec/authorizationPages.md) */
export type SignupReplyReply = Extract<Reply, "ReplyConsent" | "ReplyNotAvailable" | "ReplyExpired" | "ReplyConnectAgain" | "ReplyNotAllowed" | "ReplySignupRefused" | "ReplySignupUnavailable">;
/** Story: Decide what my assistant can do / The signup page is a step of the same request (spec/authorizationPages.md) */
export type LeaveSignupReplyReply = Extract<Reply, "ReplyConsent" | "ReplyNotAvailable" | "ReplyExpired" | "ReplyNotAllowed" | "ReplySignupUnavailable">;
/** Story: Decide what my assistant can do / Only Allow on a consent page returns a code to the assistant (spec/authorizationPages.md) */
export type ApproveReplyReply = Extract<Reply, "ReplyConsentRetry" | "ReplyApproved" | "ReplyNotAvailable" | "ReplyExpired" | "ReplyConnectAgain" | "ReplyNotAllowed">;
/** Story: Decide what my assistant can do / Cancel or Don't allow returns to the assistant with a refusal (spec/authorizationPages.md) */
export type CancelReplyReply = Extract<Reply, "ReplyDeclined" | "ReplyNotAvailable" | "ReplyExpired" | "ReplyNotAllowed">;

/** One variant per transition in the spec. */
export type Event =
  | { type: "openPage"; reply: Reply; turnstileOn: boolean }
  | { type: "returnFromCloud"; reply: Reply }
  | { type: "retryConnection"; reply: Reply }
  | { type: "solveCheck" }
  | { type: "expireCheck" }
  | { type: "submitPhone"; reply: Reply }
  | { type: "submitCode"; reply: Reply }
  | { type: "resendCode"; reply: Reply }
  | { type: "changePhone"; reply: Reply }
  | { type: "openSignup"; reply: Reply }
  | { type: "submitSignup"; reply: Reply }
  | { type: "leaveSignup"; reply: Reply }
  | { type: "approve"; reply: Reply }
  | { type: "cancelRequest"; reply: Reply };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/authorizationPages.md","transitions":{"openPage":"Story: See one clear page at each step of connecting my assistant / Opening the connection link shows sign-in, consent, Cloud sign-in or a message","returnFromCloud":"Story: See one clear page at each step of connecting my assistant / The return from Cloud sign-in and the retry link resume the same request","retryConnection":"Story: See one clear page at each step of connecting my assistant / The return from Cloud sign-in and the retry link resume the same request","solveCheck":"Story: Prove my phone on this page / The phone page shows a security check only when the site has one","expireCheck":"Story: Prove my phone on this page / The phone page shows a security check only when the site has one","submitPhone":"Story: Prove my phone on this page / The phone page sends a code or tells why it did not","submitCode":"Story: Prove my phone on this page / The code page appears only after this request sent a code","resendCode":"Story: Prove my phone on this page / The code page appears only after this request sent a code","changePhone":"Story: Prove my phone on this page / The code page appears only after this request sent a code","openSignup":"Story: Decide what my assistant can do / The signup page is a step of the same request","submitSignup":"Story: Decide what my assistant can do / The signup page is a step of the same request","leaveSignup":"Story: Decide what my assistant can do / The signup page is a step of the same request","approve":"Story: Decide what my assistant can do / Only Allow on a consent page returns a code to the assistant","cancelRequest":"Story: Decide what my assistant can do / Cancel or Don't allow returns to the assistant with a refusal"},"guards":{"openPage":"Story: See one clear page at each step of connecting my assistant / Opening the connection link shows sign-in, consent, Cloud sign-in or a message","returnFromCloud":"Story: See one clear page at each step of connecting my assistant / The return from Cloud sign-in and the retry link resume the same request","retryConnection":"Story: See one clear page at each step of connecting my assistant / The return from Cloud sign-in and the retry link resume the same request","solveCheck":"Story: Prove my phone on this page / The phone page shows a security check only when the site has one","expireCheck":"Story: Prove my phone on this page / The phone page shows a security check only when the site has one","submitPhone":"Story: Prove my phone on this page / The phone page sends a code or tells why it did not","submitCode":"Story: Prove my phone on this page / The code page appears only after this request sent a code","resendCode":"Story: Prove my phone on this page / The code page appears only after this request sent a code","changePhone":"Story: Prove my phone on this page / The code page appears only after this request sent a code","openSignup":"Story: Decide what my assistant can do / The signup page is a step of the same request","submitSignup":"Story: Decide what my assistant can do / The signup page is a step of the same request","leaveSignup":"Story: Decide what my assistant can do / The signup page is a step of the same request","approve":"Story: Decide what my assistant can do / Only Allow on a consent page returns a code to the assistant","cancelRequest":"Story: Decide what my assistant can do / Cancel or Don't allow returns to the assistant with a refusal"},"schemas":{"AuthView":"Story: See one clear page at each step of connecting my assistant / The server reply selects the page view","Reply":"Story: See one clear page at each step of connecting my assistant / The server reply selects the page view","FieldError":"Story: See one clear page at each step of connecting my assistant / The server reply selects the page view","SecurityCheck":"Story: See one clear page at each step of connecting my assistant / The server reply selects the page view","AuthPage":"Story: See one clear page at each step of connecting my assistant / The server reply selects the page view","Offers":"Story: See one clear page at each step of connecting my assistant / The server reply selects the page view","ClientLabel":"Story: Decide what my assistant can do / The consent page names the client as its claim and lists every scope","ConsentParts":"Story: Decide what my assistant can do / The consent page names the client as its claim and lists every scope","ConsentPrimary":"Story: Decide what my assistant can do / A new person sees Finish signup as the main action on the consent page","SignupDraftBinding":"Story: Decide what my assistant can do / The signup form shows the draft that the person approved in the agent","SignupPrefillRequest":"Story: Decide what my assistant can do / The signup form shows the draft that the person approved in the agent","CalendarDate":"Story: Decide what my assistant can do / The signup form takes the birthday and counts the age on the Clock date","Scope":"Story: Decide what my assistant can do / Each scope shows as one short sentence, never as its scope name","PageChrome":"Story: Understand a page that stops the connection / Every page shows the brand mark and the legal links","ConsentViewAuthView":"Story: See one clear page at each step of connecting my assistant / The server reply selects the page view","MessageViewAuthView":"Story: See one clear page at each step of connecting my assistant / The server reply selects the page view","FinalAuthView":"Story: See one clear page at each step of connecting my assistant / The server reply selects the page view","RendersPageAuthView":"Story: See one clear page at each step of connecting my assistant / The server reply selects the page view","ShowsPhoneFieldAuthView":"Story: See one clear page at each step of connecting my assistant / The server reply selects the page view","ShowsCodeFieldAuthView":"Story: See one clear page at each step of connecting my assistant / The server reply selects the page view","OpenReplyReply":"Story: See one clear page at each step of connecting my assistant / Opening the connection link shows sign-in, consent, Cloud sign-in or a message","CloudReturnReplyReply":"Story: See one clear page at each step of connecting my assistant / The return from Cloud sign-in and the retry link resume the same request","PhoneFieldReplyReply":"Story: Prove my phone on this page / The phone page sends a code or tells why it did not","PhoneReplyReply":"Story: Prove my phone on this page / The phone page sends a code or tells why it did not","CodeReplyReply":"Story: Prove my phone on this page / The code page appears only after this request sent a code","CodeResendReplyReply":"Story: Prove my phone on this page / The code page appears only after this request sent a code","ChangePhoneReplyReply":"Story: Prove my phone on this page / The code page appears only after this request sent a code","SignupOpenReplyReply":"Story: Decide what my assistant can do / The signup page is a step of the same request","SignupReplyReply":"Story: Decide what my assistant can do / The signup page is a step of the same request","LeaveSignupReplyReply":"Story: Decide what my assistant can do / The signup page is a step of the same request","ApproveReplyReply":"Story: Decide what my assistant can do / Only Allow on a consent page returns a code to the assistant","CancelReplyReply":"Story: Decide what my assistant can do / Cancel or Don't allow returns to the assistant with a refusal"}};

/** Story: See one clear page at each step of connecting my assistant / The server reply selects the page view (spec/authorizationPages.md) */
export const initial: AuthPage = { view: "Opening", fieldError: "NoFieldError", securityCheck: "CheckOff", turnstileOn: false, codeSent: false, phoneChanged: false, consentSeen: false, approved: false };
/** Story: See one clear page at each step of connecting my assistant / The server reply selects the page view (spec/authorizationPages.md) */
export const noOffers: Offers = { sendCode: false, continueCode: false, resendCode: false, changeNumber: false, allow: false, retryAllow: false, dontAllow: false, cancel: false, retryLink: false, finishSignup: false, backToConsent: false };
/** Story: Decide what my assistant can do / Each scope shows as one short sentence, never as its scope name (spec/authorizationPages.md) */
export const defaultScopes: Scope[] = ["AppsRead", "MembershipRead", "ProfileWrite"];
/** Story: Decide what my assistant can do / Each scope shows as one short sentence, never as its scope name (spec/authorizationPages.md) */
export const scopes: Scope[] = ["AppsRead", "MembershipRead", "ProfileWrite", "ProfileRead", "PhotosUse"];

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: AuthPage): boolean {
  return alwaysSecurityCheckOnlyOnPhonePage(current) && alwaysFieldErrorStaysOnItsPage(current) && alwaysCodePageFollowsSentCode(current) && alwaysSignupFollowsConsent(current) && alwaysConsentPageIsRecorded(current) && alwaysApprovalFollowsConsent(current);
}

/** Story: See one clear page at each step of connecting my assistant / The server reply selects the page view (spec/authorizationPages.md) @throws {never} */
//@ pure
export function viewFor(reply: Reply): AuthView {
  return reply === "ReplyPhone" || reply === "ReplyCheckFailed" || reply === "ReplyPhoneInvalid" || reply === "ReplyTooManyCodes" || reply === "ReplySendUnavailable" ? "PhoneView" : (reply === "ReplyCode" || reply === "ReplyCodeRejected" || reply === "ReplyCodeResent" || reply === "ReplyCodeResendRateLimited" || reply === "ReplyCodeResendFailed" ? "CodeView" : (reply === "ReplyConsent" ? "ConsentView" : (reply === "ReplyConsentRetry" ? "ConsentRetryView" : (reply === "ReplyCloud" ? "CloudView" : (reply === "ReplyApproved" ? "ApprovedView" : (reply === "ReplyDeclined" ? "DeclinedView" : (reply === "ReplyLinkInvalid" ? "LinkInvalidView" : (reply === "ReplyTooManyTries" ? "TooManyTriesView" : (reply === "ReplyNotAvailable" ? "NotAvailableView" : (reply === "ReplyExpired" ? "PageExpiredView" : (reply === "ReplyAlreadySignedIn" ? "AlreadySignedInView" : (reply === "ReplyCheckNumber" ? "CheckNumberView" : (reply === "ReplyConnectAgain" ? "ConnectAgainView" : (reply === "ReplyRetryLater" ? "PleaseRetryView" : (reply === "ReplySignupUnavailable" ? "SignupUnavailableView" : (reply === "ReplySignInUnavailable" ? "SignInUnavailableView" : (reply === "ReplySignupForm" || reply === "ReplySignupRefused" ? "SignupView" : "NotAllowedView")))))))))))))))));
}

/** Story: See one clear page at each step of connecting my assistant / The server reply selects the page view (spec/authorizationPages.md) @throws {never} */
//@ pure
export function errorFor(reply: Reply): FieldError {
  return reply === "ReplyCheckFailed" ? "CheckNotPassed" : (reply === "ReplyPhoneInvalid" ? "PhoneNotValid" : (reply === "ReplyTooManyCodes" ? "CodesRateLimited" : (reply === "ReplySendUnavailable" ? "CodeSendFailed" : (reply === "ReplyCodeRejected" ? "CodeNotAccepted" : (reply === "ReplyCodeResent" ? "CodeResent" : (reply === "ReplyCodeResendRateLimited" ? "CodeResendRateLimited" : (reply === "ReplyCodeResendFailed" ? "CodeResendFailed" : "NoFieldError")))))));
}

/** Story: See one clear page at each step of connecting my assistant / The server reply selects the page view (spec/authorizationPages.md) @throws {never} */
//@ pure
export function checkFor(view: AuthView, turnstileOn: boolean): SecurityCheck {
  return view === "PhoneView" && turnstileOn ? "CheckWaiting" : "CheckOff";
}

/** Story: See one clear page at each step of connecting my assistant / The server reply selects the page view (spec/authorizationPages.md) @throws {never} */
//@ pure
export function isConsentView(view: AuthView): boolean {
  return view === "ConsentView" || view === "ConsentRetryView";
}

/** Story: See one clear page at each step of connecting my assistant / The server reply selects the page view (spec/authorizationPages.md) @throws {never} */
//@ pure
export function isMessageView(view: AuthView): boolean {
  return view === "LinkInvalidView" || view === "TooManyTriesView" || view === "NotAvailableView" || view === "PageExpiredView" || view === "AlreadySignedInView" || view === "CheckNumberView" || view === "ConnectAgainView" || view === "PleaseRetryView" || view === "SignupUnavailableView" || view === "SignInUnavailableView" || view === "NotAllowedView";
}

/** Story: See one clear page at each step of connecting my assistant / The server reply selects the page view (spec/authorizationPages.md) @throws {never} */
//@ pure
export function isFinal(view: AuthView): boolean {
  return view === "ApprovedView" || view === "DeclinedView" || (isMessageView(view) && view !== "PleaseRetryView");
}

/** Story: See one clear page at each step of connecting my assistant / The server reply selects the page view (spec/authorizationPages.md) @throws {never} */
//@ pure
export function rendersPage(view: AuthView): boolean {
  return !(view === "Opening" || view === "CloudView" || view === "ApprovedView" || view === "DeclinedView");
}

/** Story: See one clear page at each step of connecting my assistant / The server reply selects the page view (spec/authorizationPages.md) @throws {never} */
//@ pure
export function showsPhoneField(view: AuthView): boolean {
  return view === "PhoneView";
}

/** Story: See one clear page at each step of connecting my assistant / The server reply selects the page view (spec/authorizationPages.md) @throws {never} */
//@ pure
export function showsCodeField(view: AuthView): boolean {
  return view === "CodeView";
}

/** Story: See one clear page at each step of connecting my assistant / The server reply selects the page view (spec/authorizationPages.md) @throws {never} */
//@ pure
export function offersFor(view: AuthView): Offers {
  return { sendCode: view === "PhoneView", continueCode: view === "CodeView", resendCode: view === "CodeView", changeNumber: view === "CodeView", allow: view === "ConsentView", retryAllow: view === "ConsentRetryView", dontAllow: isConsentView(view), cancel: view === "PhoneView" || view === "CodeView", retryLink: view === "PleaseRetryView", finishSignup: view === "SignupView", backToConsent: view === "SignupView" };
}

/** Story: See one clear page at each step of connecting my assistant / The server reply selects the page view (spec/authorizationPages.md) @throws {never} */
//@ pure
export function showReply(reply: Reply, page: AuthPage): AuthPage {
  const local_0: AuthView = viewFor(reply);
  return { view: local_0, fieldError: errorFor(reply), securityCheck: checkFor(local_0, page.turnstileOn), turnstileOn: page.turnstileOn, codeSent: page.codeSent || reply === "ReplyCode", phoneChanged: page.phoneChanged, consentSeen: page.consentSeen || isConsentView(local_0), approved: page.approved || reply === "ReplyApproved" };
}

/** Story: See one clear page at each step of connecting my assistant / Opening the connection link shows sign-in, consent, Cloud sign-in or a message (spec/authorizationPages.md) @throws {never} */
//@ pure
export function isOpenReply(reply: Reply): boolean {
  return reply === "ReplyPhone" || reply === "ReplyConsent" || reply === "ReplyCloud" || reply === "ReplyRetryLater" || reply === "ReplyLinkInvalid" || reply === "ReplyTooManyTries" || reply === "ReplyNotAvailable" || reply === "ReplySignInUnavailable";
}

/** Story: See one clear page at each step of connecting my assistant / Opening the connection link shows sign-in, consent, Cloud sign-in or a message (spec/authorizationPages.md) @throws {never} */
//@ pure
export function canOpenPage(page: AuthPage, reply: Reply): boolean {
  return page.view === "Opening" && isOpenReply(reply);
}

/** Story: See one clear page at each step of connecting my assistant / Opening the connection link shows sign-in, consent, Cloud sign-in or a message (spec/authorizationPages.md) @throws {never} */
//@ pure
export function openPage(page: AuthPage, reply: Reply, turnstileOn: boolean): AuthPage {
  //@ ensures (inv(page) && canOpenPage(page, reply)) ==> alwaysSecurityCheckOnlyOnPhonePage(\result)
  //@ ensures (inv(page) && canOpenPage(page, reply)) ==> alwaysFieldErrorStaysOnItsPage(\result)
  //@ ensures (inv(page) && canOpenPage(page, reply)) ==> alwaysCodePageFollowsSentCode(\result)
  //@ ensures (inv(page) && canOpenPage(page, reply)) ==> alwaysSignupFollowsConsent(\result)
  //@ ensures (inv(page) && canOpenPage(page, reply)) ==> alwaysConsentPageIsRecorded(\result)
  //@ ensures (inv(page) && canOpenPage(page, reply)) ==> alwaysApprovalFollowsConsent(\result)
  //@ ensures (inv(page) && canOpenPage(page, reply)) ==> stepPhoneSubmitNeedsSolvedCheck(page, "openPage", \result)
  //@ ensures (inv(page) && canOpenPage(page, reply)) ==> stepCodePageOnlyAfterPhoneSubmit(page, "openPage", \result)
  //@ ensures (inv(page) && canOpenPage(page, reply)) ==> stepSignupNeverApproves(page, "openPage", \result)
  //@ ensures (inv(page) && canOpenPage(page, reply)) ==> stepApprovalOnlyByAllow(page, "openPage", \result)
  //@ ensures (inv(page) && canOpenPage(page, reply)) ==> stepConsentNeedsKnownPerson(page, "openPage", \result)
  //@ ensures (inv(page) && canOpenPage(page, reply)) ==> stepFinalViewsStay(page, \result)
  return showReply(reply, ({ ...page, turnstileOn: turnstileOn } as AuthPage));
}

/** Story: See one clear page at each step of connecting my assistant / The return from Cloud sign-in and the retry link resume the same request (spec/authorizationPages.md) @throws {never} */
//@ pure
export function isCloudReturnReply(reply: Reply): boolean {
  return reply === "ReplyConsent" || reply === "ReplyRetryLater" || reply === "ReplyExpired" || reply === "ReplyLinkInvalid" || reply === "ReplyConnectAgain";
}

/** Story: See one clear page at each step of connecting my assistant / The return from Cloud sign-in and the retry link resume the same request (spec/authorizationPages.md) @throws {never} */
//@ pure
export function canReturnFromCloud(page: AuthPage, reply: Reply): boolean {
  return page.view === "CloudView" && isCloudReturnReply(reply);
}

/** Story: See one clear page at each step of connecting my assistant / The return from Cloud sign-in and the retry link resume the same request (spec/authorizationPages.md) @throws {never} */
//@ pure
export function returnFromCloud(page: AuthPage, reply: Reply): AuthPage {
  //@ ensures (inv(page) && canReturnFromCloud(page, reply)) ==> alwaysSecurityCheckOnlyOnPhonePage(\result)
  //@ ensures (inv(page) && canReturnFromCloud(page, reply)) ==> alwaysFieldErrorStaysOnItsPage(\result)
  //@ ensures (inv(page) && canReturnFromCloud(page, reply)) ==> alwaysCodePageFollowsSentCode(\result)
  //@ ensures (inv(page) && canReturnFromCloud(page, reply)) ==> alwaysSignupFollowsConsent(\result)
  //@ ensures (inv(page) && canReturnFromCloud(page, reply)) ==> alwaysConsentPageIsRecorded(\result)
  //@ ensures (inv(page) && canReturnFromCloud(page, reply)) ==> alwaysApprovalFollowsConsent(\result)
  //@ ensures (inv(page) && canReturnFromCloud(page, reply)) ==> stepPhoneSubmitNeedsSolvedCheck(page, "returnFromCloud", \result)
  //@ ensures (inv(page) && canReturnFromCloud(page, reply)) ==> stepCodePageOnlyAfterPhoneSubmit(page, "returnFromCloud", \result)
  //@ ensures (inv(page) && canReturnFromCloud(page, reply)) ==> stepSignupNeverApproves(page, "returnFromCloud", \result)
  //@ ensures (inv(page) && canReturnFromCloud(page, reply)) ==> stepApprovalOnlyByAllow(page, "returnFromCloud", \result)
  //@ ensures (inv(page) && canReturnFromCloud(page, reply)) ==> stepConsentNeedsKnownPerson(page, "returnFromCloud", \result)
  //@ ensures (inv(page) && canReturnFromCloud(page, reply)) ==> stepFinalViewsStay(page, \result)
  return showReply(reply, page);
}

/** Story: See one clear page at each step of connecting my assistant / The return from Cloud sign-in and the retry link resume the same request (spec/authorizationPages.md) @throws {never} */
//@ pure
export function canRetryConnection(page: AuthPage, reply: Reply): boolean {
  return page.view === "PleaseRetryView" && (isOpenReply(reply) || isCloudReturnReply(reply));
}

/** Story: See one clear page at each step of connecting my assistant / The return from Cloud sign-in and the retry link resume the same request (spec/authorizationPages.md) @throws {never} */
//@ pure
export function retryConnection(page: AuthPage, reply: Reply): AuthPage {
  //@ ensures (inv(page) && canRetryConnection(page, reply)) ==> alwaysSecurityCheckOnlyOnPhonePage(\result)
  //@ ensures (inv(page) && canRetryConnection(page, reply)) ==> alwaysFieldErrorStaysOnItsPage(\result)
  //@ ensures (inv(page) && canRetryConnection(page, reply)) ==> alwaysCodePageFollowsSentCode(\result)
  //@ ensures (inv(page) && canRetryConnection(page, reply)) ==> alwaysSignupFollowsConsent(\result)
  //@ ensures (inv(page) && canRetryConnection(page, reply)) ==> alwaysConsentPageIsRecorded(\result)
  //@ ensures (inv(page) && canRetryConnection(page, reply)) ==> alwaysApprovalFollowsConsent(\result)
  //@ ensures (inv(page) && canRetryConnection(page, reply)) ==> stepPhoneSubmitNeedsSolvedCheck(page, "retryConnection", \result)
  //@ ensures (inv(page) && canRetryConnection(page, reply)) ==> stepCodePageOnlyAfterPhoneSubmit(page, "retryConnection", \result)
  //@ ensures (inv(page) && canRetryConnection(page, reply)) ==> stepSignupNeverApproves(page, "retryConnection", \result)
  //@ ensures (inv(page) && canRetryConnection(page, reply)) ==> stepApprovalOnlyByAllow(page, "retryConnection", \result)
  //@ ensures (inv(page) && canRetryConnection(page, reply)) ==> stepConsentNeedsKnownPerson(page, "retryConnection", \result)
  //@ ensures (inv(page) && canRetryConnection(page, reply)) ==> stepFinalViewsStay(page, \result)
  return showReply(reply, page);
}

/** Story: See one clear page at each step of connecting my assistant / A posted form names the page that sent it (spec/authorizationPages.md) @throws {never} */
//@ pure
export function storedStepView(stepWord: string): AuthView {
  return stepWord === "phone" ? "PhoneView" : (stepWord === "code" ? "CodeView" : (stepWord === "consent" || stepWord === "enrolling" || stepWord === "enrolled" ? "ConsentView" : "PageExpiredView"));
}

/** Story: See one clear page at each step of connecting my assistant / A posted form names the page that sent it (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawStoredStepShowsAFormPageOrExpires(stepWord: string): boolean {
  //@ ensures \result === true
  const local_1: AuthView = storedStepView(stepWord);
  return local_1 === "PhoneView" || local_1 === "CodeView" || local_1 === "ConsentView" || local_1 === "PageExpiredView";
}

/** Story: See one clear page at each step of connecting my assistant / A posted form names the page that sent it (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawUnknownStepShowsNoForm(stepWord: string): boolean {
  //@ ensures \result === true
  return !(stepWord !== "phone" && stepWord !== "code" && stepWord !== "consent" && stepWord !== "enrolling" && stepWord !== "enrolled") || equal_authorizationPages(offersFor(storedStepView(stepWord)), noOffers);
}

/** Story: Prove my phone on this page / The phone page shows a security check only when the site has one (spec/authorizationPages.md) @throws {never} */
//@ pure
export function canSolveCheck(page: AuthPage): boolean {
  return page.view === "PhoneView" && (page.securityCheck === "CheckWaiting" || page.securityCheck === "CheckExpired");
}

/** Story: Prove my phone on this page / The phone page shows a security check only when the site has one (spec/authorizationPages.md) @throws {never} */
//@ pure
export function solveCheck(page: AuthPage): AuthPage {
  //@ ensures (inv(page) && canSolveCheck(page)) ==> alwaysSecurityCheckOnlyOnPhonePage(\result)
  //@ ensures (inv(page) && canSolveCheck(page)) ==> alwaysFieldErrorStaysOnItsPage(\result)
  //@ ensures (inv(page) && canSolveCheck(page)) ==> alwaysCodePageFollowsSentCode(\result)
  //@ ensures (inv(page) && canSolveCheck(page)) ==> alwaysSignupFollowsConsent(\result)
  //@ ensures (inv(page) && canSolveCheck(page)) ==> alwaysConsentPageIsRecorded(\result)
  //@ ensures (inv(page) && canSolveCheck(page)) ==> alwaysApprovalFollowsConsent(\result)
  //@ ensures (inv(page) && canSolveCheck(page)) ==> stepPhoneSubmitNeedsSolvedCheck(page, "solveCheck", \result)
  //@ ensures (inv(page) && canSolveCheck(page)) ==> stepCodePageOnlyAfterPhoneSubmit(page, "solveCheck", \result)
  //@ ensures (inv(page) && canSolveCheck(page)) ==> stepSignupNeverApproves(page, "solveCheck", \result)
  //@ ensures (inv(page) && canSolveCheck(page)) ==> stepApprovalOnlyByAllow(page, "solveCheck", \result)
  //@ ensures (inv(page) && canSolveCheck(page)) ==> stepConsentNeedsKnownPerson(page, "solveCheck", \result)
  //@ ensures (inv(page) && canSolveCheck(page)) ==> stepFinalViewsStay(page, \result)
  return { ...page, securityCheck: "CheckSolved" };
}

/** Story: Prove my phone on this page / The phone page shows a security check only when the site has one (spec/authorizationPages.md) @throws {never} */
//@ pure
export function canExpireCheck(page: AuthPage): boolean {
  return page.view === "PhoneView" && page.securityCheck === "CheckSolved";
}

/** Story: Prove my phone on this page / The phone page shows a security check only when the site has one (spec/authorizationPages.md) @throws {never} */
//@ pure
export function expireCheck(page: AuthPage): AuthPage {
  //@ ensures (inv(page) && canExpireCheck(page)) ==> alwaysSecurityCheckOnlyOnPhonePage(\result)
  //@ ensures (inv(page) && canExpireCheck(page)) ==> alwaysFieldErrorStaysOnItsPage(\result)
  //@ ensures (inv(page) && canExpireCheck(page)) ==> alwaysCodePageFollowsSentCode(\result)
  //@ ensures (inv(page) && canExpireCheck(page)) ==> alwaysSignupFollowsConsent(\result)
  //@ ensures (inv(page) && canExpireCheck(page)) ==> alwaysConsentPageIsRecorded(\result)
  //@ ensures (inv(page) && canExpireCheck(page)) ==> alwaysApprovalFollowsConsent(\result)
  //@ ensures (inv(page) && canExpireCheck(page)) ==> stepPhoneSubmitNeedsSolvedCheck(page, "expireCheck", \result)
  //@ ensures (inv(page) && canExpireCheck(page)) ==> stepCodePageOnlyAfterPhoneSubmit(page, "expireCheck", \result)
  //@ ensures (inv(page) && canExpireCheck(page)) ==> stepSignupNeverApproves(page, "expireCheck", \result)
  //@ ensures (inv(page) && canExpireCheck(page)) ==> stepApprovalOnlyByAllow(page, "expireCheck", \result)
  //@ ensures (inv(page) && canExpireCheck(page)) ==> stepConsentNeedsKnownPerson(page, "expireCheck", \result)
  //@ ensures (inv(page) && canExpireCheck(page)) ==> stepFinalViewsStay(page, \result)
  return { ...page, securityCheck: "CheckExpired" };
}

/** Story: Prove my phone on this page / The phone page shows a security check only when the site has one (spec/authorizationPages.md) @throws {never} */
//@ pure
export function alwaysSecurityCheckOnlyOnPhonePage(page: AuthPage): boolean {
  return (page.securityCheck !== "CheckOff") === (page.view === "PhoneView" && page.turnstileOn);
}

/** Story: Prove my phone on this page / The phone page sends a code or tells why it did not (spec/authorizationPages.md) @throws {never} */
//@ pure
export function codeSendFailureReply(rateLimited: boolean): Reply {
  return rateLimited ? "ReplyTooManyCodes" : "ReplySendUnavailable";
}

/** Story: Prove my phone on this page / The phone page sends a code or tells why it did not (spec/authorizationPages.md) @throws {never} */
//@ pure
export function isPhoneFieldReply(reply: Reply): boolean {
  return reply === "ReplyCheckFailed" || reply === "ReplyPhoneInvalid" || reply === "ReplyTooManyCodes" || reply === "ReplySendUnavailable";
}

/** Story: Prove my phone on this page / The phone page sends a code or tells why it did not (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawCodeSendFailureStaysOnThePhonePage(rateLimited: boolean): boolean {
  //@ ensures \result === true
  const local_2: Reply = codeSendFailureReply(rateLimited);
  return isPhoneFieldReply(local_2) && viewFor(local_2) === "PhoneView" && errorFor(local_2) !== "NoFieldError";
}

/** Story: Prove my phone on this page / The phone page sends a code or tells why it did not (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawPhoneFieldReplyShowsThePhonePage(reply: Reply): boolean {
  //@ ensures \result === true
  return !isPhoneFieldReply(reply) || (viewFor(reply) === "PhoneView" && errorFor(reply) !== "NoFieldError");
}

/** Story: Prove my phone on this page / The phone page sends a code or tells why it did not (spec/authorizationPages.md) @throws {never} */
//@ pure
export function isPhoneReply(reply: Reply): boolean {
  return reply === "ReplyCode" || reply === "ReplyCheckFailed" || reply === "ReplyPhoneInvalid" || reply === "ReplyTooManyCodes" || reply === "ReplySendUnavailable" || reply === "ReplyExpired" || reply === "ReplyAlreadySignedIn" || reply === "ReplyNotAllowed" || reply === "ReplyNotAvailable";
}

/** Story: Prove my phone on this page / The phone page sends a code or tells why it did not (spec/authorizationPages.md) @throws {never} */
//@ pure
export function canSubmitPhone(page: AuthPage, reply: Reply): boolean {
  return page.view === "PhoneView" && (page.securityCheck === "CheckOff" || page.securityCheck === "CheckSolved") && isPhoneReply(reply) && (!(reply === "ReplyCheckFailed") || page.turnstileOn);
}

/** Story: Prove my phone on this page / The phone page sends a code or tells why it did not (spec/authorizationPages.md) @throws {never} */
//@ pure
export function submitPhone(page: AuthPage, reply: Reply): AuthPage {
  //@ ensures (inv(page) && canSubmitPhone(page, reply)) ==> alwaysSecurityCheckOnlyOnPhonePage(\result)
  //@ ensures (inv(page) && canSubmitPhone(page, reply)) ==> alwaysFieldErrorStaysOnItsPage(\result)
  //@ ensures (inv(page) && canSubmitPhone(page, reply)) ==> alwaysCodePageFollowsSentCode(\result)
  //@ ensures (inv(page) && canSubmitPhone(page, reply)) ==> alwaysSignupFollowsConsent(\result)
  //@ ensures (inv(page) && canSubmitPhone(page, reply)) ==> alwaysConsentPageIsRecorded(\result)
  //@ ensures (inv(page) && canSubmitPhone(page, reply)) ==> alwaysApprovalFollowsConsent(\result)
  //@ ensures (inv(page) && canSubmitPhone(page, reply)) ==> stepPhoneSubmitNeedsSolvedCheck(page, "submitPhone", \result)
  //@ ensures (inv(page) && canSubmitPhone(page, reply)) ==> stepCodePageOnlyAfterPhoneSubmit(page, "submitPhone", \result)
  //@ ensures (inv(page) && canSubmitPhone(page, reply)) ==> stepSignupNeverApproves(page, "submitPhone", \result)
  //@ ensures (inv(page) && canSubmitPhone(page, reply)) ==> stepApprovalOnlyByAllow(page, "submitPhone", \result)
  //@ ensures (inv(page) && canSubmitPhone(page, reply)) ==> stepConsentNeedsKnownPerson(page, "submitPhone", \result)
  //@ ensures (inv(page) && canSubmitPhone(page, reply)) ==> stepFinalViewsStay(page, \result)
  return showReply(reply, page);
}

/** Story: Prove my phone on this page / The phone page sends a code or tells why it did not (spec/authorizationPages.md) @throws {never} */
//@ pure
export function stepPhoneSubmitNeedsSolvedCheck(before: AuthPage, via: string, after: AuthPage): boolean {
  return !(via === "submitPhone") || (before.securityCheck === "CheckOff" || before.securityCheck === "CheckSolved");
}

/** Story: Prove my phone on this page / The phone page sends a code or tells why it did not (spec/authorizationPages.md) @throws {never} */
//@ pure
export function alwaysFieldErrorStaysOnItsPage(page: AuthPage): boolean {
  return (!(page.fieldError === "CodeNotAccepted" || page.fieldError === "CodeResent" || page.fieldError === "CodeResendRateLimited" || page.fieldError === "CodeResendFailed") || page.view === "CodeView") && (!(page.fieldError === "CheckNotPassed" || page.fieldError === "PhoneNotValid" || page.fieldError === "CodesRateLimited" || page.fieldError === "CodeSendFailed") || page.view === "PhoneView") && (!(page.fieldError === "CheckNotPassed") || page.turnstileOn);
}

/** Story: Prove my phone on this page / The code page appears only after this request sent a code (spec/authorizationPages.md) @throws {never} */
//@ pure
export function isCodeReply(reply: Reply): boolean {
  return reply === "ReplyConsent" || reply === "ReplyCodeRejected" || reply === "ReplyCheckNumber" || reply === "ReplyExpired" || reply === "ReplyNotAllowed" || reply === "ReplyNotAvailable";
}

/** Story: Prove my phone on this page / The code page appears only after this request sent a code (spec/authorizationPages.md) @throws {never} */
//@ pure
export function canSubmitCode(page: AuthPage, reply: Reply): boolean {
  return page.view === "CodeView" && page.codeSent && isCodeReply(reply);
}

/** Story: Prove my phone on this page / The code page appears only after this request sent a code (spec/authorizationPages.md) @throws {never} */
//@ pure
export function submitCode(page: AuthPage, reply: Reply): AuthPage {
  //@ ensures (inv(page) && canSubmitCode(page, reply)) ==> alwaysSecurityCheckOnlyOnPhonePage(\result)
  //@ ensures (inv(page) && canSubmitCode(page, reply)) ==> alwaysFieldErrorStaysOnItsPage(\result)
  //@ ensures (inv(page) && canSubmitCode(page, reply)) ==> alwaysCodePageFollowsSentCode(\result)
  //@ ensures (inv(page) && canSubmitCode(page, reply)) ==> alwaysSignupFollowsConsent(\result)
  //@ ensures (inv(page) && canSubmitCode(page, reply)) ==> alwaysConsentPageIsRecorded(\result)
  //@ ensures (inv(page) && canSubmitCode(page, reply)) ==> alwaysApprovalFollowsConsent(\result)
  //@ ensures (inv(page) && canSubmitCode(page, reply)) ==> stepPhoneSubmitNeedsSolvedCheck(page, "submitCode", \result)
  //@ ensures (inv(page) && canSubmitCode(page, reply)) ==> stepCodePageOnlyAfterPhoneSubmit(page, "submitCode", \result)
  //@ ensures (inv(page) && canSubmitCode(page, reply)) ==> stepSignupNeverApproves(page, "submitCode", \result)
  //@ ensures (inv(page) && canSubmitCode(page, reply)) ==> stepApprovalOnlyByAllow(page, "submitCode", \result)
  //@ ensures (inv(page) && canSubmitCode(page, reply)) ==> stepConsentNeedsKnownPerson(page, "submitCode", \result)
  //@ ensures (inv(page) && canSubmitCode(page, reply)) ==> stepFinalViewsStay(page, \result)
  return showReply(reply, page);
}

/** Story: Prove my phone on this page / The code page appears only after this request sent a code (spec/authorizationPages.md) @throws {never} */
//@ pure
export function isCodeResendReply(reply: Reply): boolean {
  return reply === "ReplyCodeResent" || reply === "ReplyCodeResendRateLimited" || reply === "ReplyCodeResendFailed" || reply === "ReplyExpired" || reply === "ReplyNotAllowed" || reply === "ReplyNotAvailable";
}

/** Story: Prove my phone on this page / The code page appears only after this request sent a code (spec/authorizationPages.md) @throws {never} */
//@ pure
export function canResendCode(page: AuthPage, reply: Reply): boolean {
  return page.view === "CodeView" && page.codeSent && isCodeResendReply(reply);
}

/** Story: Prove my phone on this page / The code page appears only after this request sent a code (spec/authorizationPages.md) @throws {never} */
//@ pure
export function resendCode(page: AuthPage, reply: Reply): AuthPage {
  //@ ensures (inv(page) && canResendCode(page, reply)) ==> alwaysSecurityCheckOnlyOnPhonePage(\result)
  //@ ensures (inv(page) && canResendCode(page, reply)) ==> alwaysFieldErrorStaysOnItsPage(\result)
  //@ ensures (inv(page) && canResendCode(page, reply)) ==> alwaysCodePageFollowsSentCode(\result)
  //@ ensures (inv(page) && canResendCode(page, reply)) ==> alwaysSignupFollowsConsent(\result)
  //@ ensures (inv(page) && canResendCode(page, reply)) ==> alwaysConsentPageIsRecorded(\result)
  //@ ensures (inv(page) && canResendCode(page, reply)) ==> alwaysApprovalFollowsConsent(\result)
  //@ ensures (inv(page) && canResendCode(page, reply)) ==> stepPhoneSubmitNeedsSolvedCheck(page, "resendCode", \result)
  //@ ensures (inv(page) && canResendCode(page, reply)) ==> stepCodePageOnlyAfterPhoneSubmit(page, "resendCode", \result)
  //@ ensures (inv(page) && canResendCode(page, reply)) ==> stepSignupNeverApproves(page, "resendCode", \result)
  //@ ensures (inv(page) && canResendCode(page, reply)) ==> stepApprovalOnlyByAllow(page, "resendCode", \result)
  //@ ensures (inv(page) && canResendCode(page, reply)) ==> stepConsentNeedsKnownPerson(page, "resendCode", \result)
  //@ ensures (inv(page) && canResendCode(page, reply)) ==> stepFinalViewsStay(page, \result)
  return showReply(reply, page);
}

/** Story: Prove my phone on this page / The code page appears only after this request sent a code (spec/authorizationPages.md) @throws {never} */
//@ pure
export function isChangePhoneReply(reply: Reply): boolean {
  return reply === "ReplyPhone" || reply === "ReplyExpired" || reply === "ReplyNotAllowed" || reply === "ReplyNotAvailable";
}

/** Story: Prove my phone on this page / The code page appears only after this request sent a code (spec/authorizationPages.md) @throws {never} */
//@ pure
export function canChangePhone(page: AuthPage, reply: Reply): boolean {
  return page.view === "CodeView" && isChangePhoneReply(reply);
}

/** Story: Prove my phone on this page / The code page appears only after this request sent a code (spec/authorizationPages.md) @throws {never} */
//@ pure
export function changePhone(page: AuthPage, reply: Reply): AuthPage {
  //@ ensures (inv(page) && canChangePhone(page, reply)) ==> alwaysSecurityCheckOnlyOnPhonePage(\result)
  //@ ensures (inv(page) && canChangePhone(page, reply)) ==> alwaysFieldErrorStaysOnItsPage(\result)
  //@ ensures (inv(page) && canChangePhone(page, reply)) ==> alwaysCodePageFollowsSentCode(\result)
  //@ ensures (inv(page) && canChangePhone(page, reply)) ==> alwaysSignupFollowsConsent(\result)
  //@ ensures (inv(page) && canChangePhone(page, reply)) ==> alwaysConsentPageIsRecorded(\result)
  //@ ensures (inv(page) && canChangePhone(page, reply)) ==> alwaysApprovalFollowsConsent(\result)
  //@ ensures (inv(page) && canChangePhone(page, reply)) ==> stepPhoneSubmitNeedsSolvedCheck(page, "changePhone", \result)
  //@ ensures (inv(page) && canChangePhone(page, reply)) ==> stepCodePageOnlyAfterPhoneSubmit(page, "changePhone", \result)
  //@ ensures (inv(page) && canChangePhone(page, reply)) ==> stepSignupNeverApproves(page, "changePhone", \result)
  //@ ensures (inv(page) && canChangePhone(page, reply)) ==> stepApprovalOnlyByAllow(page, "changePhone", \result)
  //@ ensures (inv(page) && canChangePhone(page, reply)) ==> stepConsentNeedsKnownPerson(page, "changePhone", \result)
  //@ ensures (inv(page) && canChangePhone(page, reply)) ==> stepFinalViewsStay(page, \result)
  return { ...showReply(reply, page), codeSent: reply === "ReplyPhone" ? false : page.codeSent, phoneChanged: page.phoneChanged || reply === "ReplyPhone" };
}

/** Story: Prove my phone on this page / The code page appears only after this request sent a code (spec/authorizationPages.md) @throws {never} */
//@ pure
export function alwaysCodePageFollowsSentCode(page: AuthPage): boolean {
  return !showsCodeField(page.view) || page.codeSent;
}

/** Story: Prove my phone on this page / The code page appears only after this request sent a code (spec/authorizationPages.md) @throws {never} */
//@ pure
export function stepCodePageOnlyAfterPhoneSubmit(before: AuthPage, via: string, after: AuthPage): boolean {
  return !(after.view === "CodeView" && before.view !== "CodeView") || (via === "submitPhone" && before.view === "PhoneView");
}

/** Story: Decide what my assistant can do / The consent page names the client as its claim and lists every scope (spec/authorizationPages.md) @throws {never} */
//@ pure
export function consentParts(view: AuthView, clientNamed: boolean): ConsentParts {
  return isConsentView(view) ? ({ client: clientNamed ? "ProvidedName" : "UnnamedAssistant", claimNote: true, returnHost: true, scopeList: true, unavailableNotice: view === "ConsentRetryView" } as ConsentParts) : ({ client: "NoClientShown", claimNote: false, returnHost: false, scopeList: false, unavailableNotice: false } as ConsentParts);
}

/** Story: Decide what my assistant can do / The consent page names the client as its claim and lists every scope (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawConsentNamesClientAndScopes(view: AuthView, clientNamed: boolean): boolean {
  //@ ensures \result === true
  const local_3: ConsentParts = consentParts(view, clientNamed);
  return !isConsentView(view) || (local_3.client !== "NoClientShown" && local_3.claimNote && local_3.returnHost && local_3.scopeList);
}

/** Story: Decide what my assistant can do / The consent page names the client as its claim and lists every scope (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawOnlyConsentPagesNameAClient(view: AuthView, clientNamed: boolean): boolean {
  //@ ensures \result === true
  return !(!isConsentView(view)) || consentParts(view, clientNamed).client === "NoClientShown";
}

/** Story: Decide what my assistant can do / A verified person can choose a separate signup step during connector authorization (spec/authorizationPages.md) @throws {never} */
//@ pure
export function offersSignupConfirmation(view: AuthView, signupAvailable: boolean): boolean {
  return view === "ConsentView" && signupAvailable;
}

/** Story: Decide what my assistant can do / A verified person can choose a separate signup step during connector authorization (spec/authorizationPages.md) @throws {never} */
//@ pure
export function showsSignupConfirmation(view: AuthView, signupSaved: boolean): boolean {
  return view === "ConsentView" && signupSaved;
}

/** Story: Decide what my assistant can do / A verified person can choose a separate signup step during connector authorization (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawConsentRetryHasNoSignup(signupAvailable: boolean): boolean {
  //@ ensures \result === true
  return !offersSignupConfirmation("ConsentRetryView", signupAvailable);
}

/** Story: Decide what my assistant can do / A verified person can choose a separate signup step during connector authorization (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawSignupNoticeRequiresSave(view: AuthView): boolean {
  //@ ensures \result === true
  return !showsSignupConfirmation(view, false);
}

/** Story: Decide what my assistant can do / The signup page is a step of the same request (spec/authorizationPages.md) @throws {never} */
//@ pure
export function isSignupOpenReply(reply: Reply): boolean {
  return reply === "ReplySignupForm" || reply === "ReplyExpired" || reply === "ReplyNotAllowed" || reply === "ReplyNotAvailable" || reply === "ReplySignupUnavailable";
}

/** Story: Decide what my assistant can do / The signup page is a step of the same request (spec/authorizationPages.md) @throws {never} */
//@ pure
export function isSignupReply(reply: Reply): boolean {
  return reply === "ReplyConsent" || reply === "ReplySignupRefused" || reply === "ReplyExpired" || reply === "ReplyNotAllowed" || reply === "ReplyNotAvailable" || reply === "ReplySignupUnavailable" || reply === "ReplyConnectAgain";
}

/** Story: Decide what my assistant can do / The signup page is a step of the same request (spec/authorizationPages.md) @throws {never} */
//@ pure
export function isLeaveSignupReply(reply: Reply): boolean {
  return reply === "ReplyConsent" || reply === "ReplyExpired" || reply === "ReplyNotAllowed" || reply === "ReplyNotAvailable" || reply === "ReplySignupUnavailable";
}

/** Story: Decide what my assistant can do / The signup page is a step of the same request (spec/authorizationPages.md) @throws {never} */
//@ pure
export function canOpenSignup(page: AuthPage, reply: Reply): boolean {
  return page.view === "ConsentView" && isSignupOpenReply(reply);
}

/** Story: Decide what my assistant can do / The signup page is a step of the same request (spec/authorizationPages.md) @throws {never} */
//@ pure
export function openSignup(page: AuthPage, reply: Reply): AuthPage {
  //@ ensures (inv(page) && canOpenSignup(page, reply)) ==> alwaysSecurityCheckOnlyOnPhonePage(\result)
  //@ ensures (inv(page) && canOpenSignup(page, reply)) ==> alwaysFieldErrorStaysOnItsPage(\result)
  //@ ensures (inv(page) && canOpenSignup(page, reply)) ==> alwaysCodePageFollowsSentCode(\result)
  //@ ensures (inv(page) && canOpenSignup(page, reply)) ==> alwaysSignupFollowsConsent(\result)
  //@ ensures (inv(page) && canOpenSignup(page, reply)) ==> alwaysConsentPageIsRecorded(\result)
  //@ ensures (inv(page) && canOpenSignup(page, reply)) ==> alwaysApprovalFollowsConsent(\result)
  //@ ensures (inv(page) && canOpenSignup(page, reply)) ==> stepPhoneSubmitNeedsSolvedCheck(page, "openSignup", \result)
  //@ ensures (inv(page) && canOpenSignup(page, reply)) ==> stepCodePageOnlyAfterPhoneSubmit(page, "openSignup", \result)
  //@ ensures (inv(page) && canOpenSignup(page, reply)) ==> stepSignupNeverApproves(page, "openSignup", \result)
  //@ ensures (inv(page) && canOpenSignup(page, reply)) ==> stepApprovalOnlyByAllow(page, "openSignup", \result)
  //@ ensures (inv(page) && canOpenSignup(page, reply)) ==> stepConsentNeedsKnownPerson(page, "openSignup", \result)
  //@ ensures (inv(page) && canOpenSignup(page, reply)) ==> stepFinalViewsStay(page, \result)
  return showReply(reply, page);
}

/** Story: Decide what my assistant can do / The signup page is a step of the same request (spec/authorizationPages.md) @throws {never} */
//@ pure
export function canSubmitSignup(page: AuthPage, reply: Reply): boolean {
  return page.view === "SignupView" && isSignupReply(reply);
}

/** Story: Decide what my assistant can do / The signup page is a step of the same request (spec/authorizationPages.md) @throws {never} */
//@ pure
export function submitSignup(page: AuthPage, reply: Reply): AuthPage {
  //@ ensures (inv(page) && canSubmitSignup(page, reply)) ==> alwaysSecurityCheckOnlyOnPhonePage(\result)
  //@ ensures (inv(page) && canSubmitSignup(page, reply)) ==> alwaysFieldErrorStaysOnItsPage(\result)
  //@ ensures (inv(page) && canSubmitSignup(page, reply)) ==> alwaysCodePageFollowsSentCode(\result)
  //@ ensures (inv(page) && canSubmitSignup(page, reply)) ==> alwaysSignupFollowsConsent(\result)
  //@ ensures (inv(page) && canSubmitSignup(page, reply)) ==> alwaysConsentPageIsRecorded(\result)
  //@ ensures (inv(page) && canSubmitSignup(page, reply)) ==> alwaysApprovalFollowsConsent(\result)
  //@ ensures (inv(page) && canSubmitSignup(page, reply)) ==> stepPhoneSubmitNeedsSolvedCheck(page, "submitSignup", \result)
  //@ ensures (inv(page) && canSubmitSignup(page, reply)) ==> stepCodePageOnlyAfterPhoneSubmit(page, "submitSignup", \result)
  //@ ensures (inv(page) && canSubmitSignup(page, reply)) ==> stepSignupNeverApproves(page, "submitSignup", \result)
  //@ ensures (inv(page) && canSubmitSignup(page, reply)) ==> stepApprovalOnlyByAllow(page, "submitSignup", \result)
  //@ ensures (inv(page) && canSubmitSignup(page, reply)) ==> stepConsentNeedsKnownPerson(page, "submitSignup", \result)
  //@ ensures (inv(page) && canSubmitSignup(page, reply)) ==> stepFinalViewsStay(page, \result)
  return showReply(reply, page);
}

/** Story: Decide what my assistant can do / The signup page is a step of the same request (spec/authorizationPages.md) @throws {never} */
//@ pure
export function canLeaveSignup(page: AuthPage, reply: Reply): boolean {
  return page.view === "SignupView" && isLeaveSignupReply(reply);
}

/** Story: Decide what my assistant can do / The signup page is a step of the same request (spec/authorizationPages.md) @throws {never} */
//@ pure
export function leaveSignup(page: AuthPage, reply: Reply): AuthPage {
  //@ ensures (inv(page) && canLeaveSignup(page, reply)) ==> alwaysSecurityCheckOnlyOnPhonePage(\result)
  //@ ensures (inv(page) && canLeaveSignup(page, reply)) ==> alwaysFieldErrorStaysOnItsPage(\result)
  //@ ensures (inv(page) && canLeaveSignup(page, reply)) ==> alwaysCodePageFollowsSentCode(\result)
  //@ ensures (inv(page) && canLeaveSignup(page, reply)) ==> alwaysSignupFollowsConsent(\result)
  //@ ensures (inv(page) && canLeaveSignup(page, reply)) ==> alwaysConsentPageIsRecorded(\result)
  //@ ensures (inv(page) && canLeaveSignup(page, reply)) ==> alwaysApprovalFollowsConsent(\result)
  //@ ensures (inv(page) && canLeaveSignup(page, reply)) ==> stepPhoneSubmitNeedsSolvedCheck(page, "leaveSignup", \result)
  //@ ensures (inv(page) && canLeaveSignup(page, reply)) ==> stepCodePageOnlyAfterPhoneSubmit(page, "leaveSignup", \result)
  //@ ensures (inv(page) && canLeaveSignup(page, reply)) ==> stepSignupNeverApproves(page, "leaveSignup", \result)
  //@ ensures (inv(page) && canLeaveSignup(page, reply)) ==> stepApprovalOnlyByAllow(page, "leaveSignup", \result)
  //@ ensures (inv(page) && canLeaveSignup(page, reply)) ==> stepConsentNeedsKnownPerson(page, "leaveSignup", \result)
  //@ ensures (inv(page) && canLeaveSignup(page, reply)) ==> stepFinalViewsStay(page, \result)
  return showReply(reply, page);
}

/** Story: Decide what my assistant can do / The signup page is a step of the same request (spec/authorizationPages.md) @throws {never} */
//@ pure
export function alwaysSignupFollowsConsent(page: AuthPage): boolean {
  return !(page.view === "SignupView") || page.consentSeen;
}

/** Story: Decide what my assistant can do / The signup page is a step of the same request (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawSignupPageShowsNoCredentialField(view: AuthView): boolean {
  //@ ensures \result === true
  return !(view === "SignupView") || (!showsPhoneField(view) && !showsCodeField(view) && equal_authorizationPages(offersFor(view), ({ ...noOffers, finishSignup: true, backToConsent: true } as Offers)));
}

/** Story: Decide what my assistant can do / The signup page is a step of the same request (spec/authorizationPages.md) @throws {never} */
//@ pure
export function stepSignupNeverApproves(before: AuthPage, via: string, after: AuthPage): boolean {
  return !(via === "openSignup" || via === "submitSignup" || via === "leaveSignup") || after.approved === before.approved;
}

/** Story: Decide what my assistant can do / The signup page is a step of the same request (spec/authorizationPages.md) @throws {never} */
//@ pure
export function sometimesSignupShown(page: AuthPage): boolean {
  return page.view === "SignupView";
}

/** Story: Decide what my assistant can do / The signup page is a step of the same request (spec/authorizationPages.md) @throws {never} */
//@ pure
export function sometimesSignupUnavailable(page: AuthPage): boolean {
  return page.view === "SignupUnavailableView";
}

/** Story: Decide what my assistant can do / A new person sees Finish signup as the main action on the consent page (spec/authorizationPages.md) @throws {never} */
//@ pure
export function consentPrimaryAction(view: AuthView, signupAvailable: boolean): ConsentPrimary {
  return offersSignupConfirmation(view, signupAvailable) ? "PrimaryFinishSignup" : (view === "ConsentView" ? "PrimaryAllow" : (view === "ConsentRetryView" ? "PrimaryTryAgain" : "NoConsentPrimary"));
}

/** Story: Decide what my assistant can do / A new person sees Finish signup as the main action on the consent page (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawNewPersonSeesFinishSignupFirst(view: AuthView, signupAvailable: boolean): boolean {
  //@ ensures \result === true
  return !offersSignupConfirmation(view, signupAvailable) || consentPrimaryAction(view, signupAvailable) === "PrimaryFinishSignup";
}

/** Story: Decide what my assistant can do / A new person sees Finish signup as the main action on the consent page (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawMemberConsentKeepsAllowFirst(view: AuthView): boolean {
  //@ ensures \result === true
  return !(view === "ConsentView") || consentPrimaryAction(view, false) === "PrimaryAllow";
}

/** Story: Decide what my assistant can do / A new person sees Finish signup as the main action on the consent page (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawRetryConsentKeepsTryAgainFirst(signupAvailable: boolean): boolean {
  //@ ensures \result === true
  return consentPrimaryAction("ConsentRetryView", signupAvailable) === "PrimaryTryAgain";
}

/** Story: Decide what my assistant can do / A new person sees Finish signup as the main action on the consent page (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawOnlyConsentPagesHaveAPrimaryAction(view: AuthView, signupAvailable: boolean): boolean {
  //@ ensures \result === true
  return !(!isConsentView(view)) || consentPrimaryAction(view, signupAvailable) === "NoConsentPrimary";
}

/** Story: Decide what my assistant can do / The signup form shows the draft that the person approved in the agent (spec/authorizationPages.md) @throws {never} */
//@ pure
export function signupPrefillAllowed(d: SignupDraftBinding, r: SignupPrefillRequest): boolean {
  return !d.used && d.client === r.client && d.app === r.app && d.phone === r.phone && r.asOf < d.expiresAt && r.ageAllowed;
}

/** Story: Decide what my assistant can do / The signup form shows the draft that the person approved in the agent (spec/authorizationPages.md) @throws {never} */
//@ pure
export function useSignupPrefill(d: SignupDraftBinding, r: SignupPrefillRequest): SignupDraftBinding {
  return signupPrefillAllowed(d, r) ? ({ ...d, used: true } as SignupDraftBinding) : d;
}

/** Story: Decide what my assistant can do / The signup form shows the draft that the person approved in the agent (spec/authorizationPages.md) @throws {never} */
//@ pure
export function signupConsentStartsTicked(prefilled: boolean): boolean {
  return false;
}

/** Story: Decide what my assistant can do / The signup form shows the draft that the person approved in the agent (spec/authorizationPages.md) @throws {never} */
//@ pure
export function signupDraftNoteShown(prefilled: boolean, refused: boolean): boolean {
  return prefilled && !refused;
}

/** Story: Decide what my assistant can do / The signup form shows the draft that the person approved in the agent (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawPrefillOnlyForItsClientAppAndPhone(d: SignupDraftBinding, r: SignupPrefillRequest): boolean {
  //@ ensures \result === true
  return !signupPrefillAllowed(d, r) || (d.client === r.client && d.app === r.app && d.phone === r.phone);
}

/** Story: Decide what my assistant can do / The signup form shows the draft that the person approved in the agent (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawPrefillAtMostOnce(d: SignupDraftBinding, r: SignupPrefillRequest, later: SignupPrefillRequest): boolean {
  //@ ensures \result === true
  return !signupPrefillAllowed(d, r) || !signupPrefillAllowed(useSignupPrefill(d, r), later);
}

/** Story: Decide what my assistant can do / The signup form shows the draft that the person approved in the agent (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawExpiredPrefillIsEmpty(d: SignupDraftBinding, r: SignupPrefillRequest): boolean {
  //@ ensures \result === true
  return !(r.asOf >= d.expiresAt) || !signupPrefillAllowed(d, r);
}

/** Story: Decide what my assistant can do / The signup form shows the draft that the person approved in the agent (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawAgeGuardRefusesPrefill(d: SignupDraftBinding, r: SignupPrefillRequest): boolean {
  //@ ensures \result === true
  return !(!r.ageAllowed) || !signupPrefillAllowed(d, r);
}

/** Story: Decide what my assistant can do / The signup form shows the draft that the person approved in the agent (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawConsentNeverPreTicked(prefilled: boolean): boolean {
  //@ ensures \result === true
  return !signupConsentStartsTicked(prefilled);
}

/** Story: Decide what my assistant can do / The signup form shows the draft that the person approved in the agent (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawRefusedSignupShowsNoDraftNote(prefilled: boolean): boolean {
  //@ ensures \result === true
  return !signupDraftNoteShown(prefilled, true);
}

/** Story: Decide what my assistant can do / The signup form takes the birthday and counts the age on the Clock date (spec/authorizationPages.md) @throws {never} */
//@ pure
export function isLeapYear(year: number): boolean {
  return remainder_authorizationPages(year, 4) === 0 && (remainder_authorizationPages(year, 100) !== 0 || remainder_authorizationPages(year, 400) === 0);
}

/** Story: Decide what my assistant can do / The signup form takes the birthday and counts the age on the Clock date (spec/authorizationPages.md) @throws {never} */
//@ pure
export function daysInMonth(year: number, month: number): number {
  return month === 2 ? (isLeapYear(year) ? 29 : 28) : (month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31);
}

/** Story: Decide what my assistant can do / The signup form takes the birthday and counts the age on the Clock date (spec/authorizationPages.md) @throws {never} */
//@ pure
export function calendarDateExists(date: CalendarDate): boolean {
  return date.year >= 1 && date.year <= 9999 && date.month >= 1 && date.month <= 12 && date.day >= 1 && date.day <= daysInMonth(date.year, date.month);
}

/** Story: Decide what my assistant can do / The signup form takes the birthday and counts the age on the Clock date (spec/authorizationPages.md) @throws {never} */
//@ pure
export function dateBefore(first: CalendarDate, second: CalendarDate): boolean {
  return first.year < second.year || (first.year === second.year && (first.month < second.month || (first.month === second.month && first.day < second.day)));
}

/** Story: Decide what my assistant can do / The signup form takes the birthday and counts the age on the Clock date (spec/authorizationPages.md) @throws {never} */
//@ pure
export function birthdayNotYetThisYear(birth: CalendarDate, today: CalendarDate): boolean {
  return today.month < birth.month || (today.month === birth.month && today.day < birth.day);
}

/** Story: Decide what my assistant can do / The signup form takes the birthday and counts the age on the Clock date (spec/authorizationPages.md) @throws {never} */
//@ pure
export function ageOnDate(birth: CalendarDate, today: CalendarDate): number {
  return exact_authorizationPages(exact_authorizationPages(today.year - birth.year) - (birthdayNotYetThisYear(birth, today) ? 1 : 0));
}

/** Story: Decide what my assistant can do / The signup form takes the birthday and counts the age on the Clock date (spec/authorizationPages.md) @throws {never} */
//@ pure
export function birthdateAccepted(birth: CalendarDate, today: CalendarDate): boolean {
  return calendarDateExists(birth) && calendarDateExists(today) && !dateBefore(today, birth) && ageOnDate(birth, today) <= 120;
}

/** Story: Decide what my assistant can do / The signup form takes the birthday and counts the age on the Clock date (spec/authorizationPages.md) @throws {never} */
//@ pure
export function signupClockDay(ms: number): number {
  return ms >= 43200000 ? quotient_authorizationPages(exact_authorizationPages(ms - 43200000), 86400000) : 0;
}

/** Story: Decide what my assistant can do / The signup form takes the birthday and counts the age on the Clock date (spec/authorizationPages.md) @throws {never} */
//@ pure
export function calendarDateOfDay(epochDay: number): CalendarDate {
  const local_4 = exact_authorizationPages((epochDay >= 0 ? epochDay : 0) + 719468);
  const local_5 = quotient_authorizationPages(local_4, 146097);
  const local_6 = exact_authorizationPages(local_4 - exact_authorizationPages(local_5 * 146097));
  const local_7 = quotient_authorizationPages(exact_authorizationPages(exact_authorizationPages(exact_authorizationPages(local_6 - quotient_authorizationPages(local_6, 1460)) + quotient_authorizationPages(local_6, 36524)) - quotient_authorizationPages(local_6, 146096)), 365);
  const local_8 = exact_authorizationPages(local_6 - exact_authorizationPages(exact_authorizationPages(exact_authorizationPages(365 * local_7) + quotient_authorizationPages(local_7, 4)) - quotient_authorizationPages(local_7, 100)));
  const local_9 = quotient_authorizationPages(exact_authorizationPages(exact_authorizationPages(5 * local_8) + 2), 153);
  const local_10 = local_9 < 10 ? exact_authorizationPages(local_9 + 3) : exact_authorizationPages(local_9 - 9);
  return { year: exact_authorizationPages(exact_authorizationPages(local_7 + exact_authorizationPages(local_5 * 400)) + (local_10 <= 2 ? 1 : 0)), month: local_10, day: exact_authorizationPages(exact_authorizationPages(local_8 - quotient_authorizationPages(exact_authorizationPages(exact_authorizationPages(153 * local_9) + 2), 5)) + 1) };
}

/** Story: Decide what my assistant can do / The signup form takes the birthday and counts the age on the Clock date (spec/authorizationPages.md) @throws {never} */
//@ pure
export function signupAdultDate(birth: CalendarDate): CalendarDate {
  const local_11 = exact_authorizationPages(birth.year + 18);
  return birth.month === 2 && birth.day === 29 && !isLeapYear(local_11) ? ({ year: local_11, month: 3, day: 1 } as CalendarDate) : ({ year: local_11, month: birth.month, day: birth.day } as CalendarDate);
}

/** Story: Decide what my assistant can do / The signup form takes the birthday and counts the age on the Clock date (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawAdultSignupDateCountsEighteen(birth: CalendarDate): boolean {
  //@ ensures \result === true
  return !calendarDateExists(birth) || ageOnDate(birth, signupAdultDate(birth)) === 18;
}

/** Story: Decide what my assistant can do / The signup form takes the birthday and counts the age on the Clock date (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawBirthdayNotYetGivesOneYearLess(birth: CalendarDate, today: CalendarDate): boolean {
  //@ ensures \result === true
  return !birthdayNotYetThisYear(birth, today) || ageOnDate(birth, today) === exact_authorizationPages(exact_authorizationPages(today.year - birth.year) - 1);
}

/** Story: Decide what my assistant can do / The signup form takes the birthday and counts the age on the Clock date (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawBirthdayReachedGivesFullYears(birth: CalendarDate, today: CalendarDate): boolean {
  //@ ensures \result === true
  return !(!birthdayNotYetThisYear(birth, today)) || ageOnDate(birth, today) === exact_authorizationPages(today.year - birth.year);
}

/** Story: Decide what my assistant can do / The signup form takes the birthday and counts the age on the Clock date (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawFutureBirthdateRefused(birth: CalendarDate, today: CalendarDate): boolean {
  //@ ensures \result === true
  return !dateBefore(today, birth) || !birthdateAccepted(birth, today);
}

/** Story: Decide what my assistant can do / The signup form takes the birthday and counts the age on the Clock date (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawImpossibleBirthdateRefused(birth: CalendarDate, today: CalendarDate): boolean {
  //@ ensures \result === true
  return !(!calendarDateExists(birth)) || !birthdateAccepted(birth, today);
}

/** Story: Decide what my assistant can do / The signup form takes the birthday and counts the age on the Clock date (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawAcceptedAgeIsBetweenZeroAnd120(birth: CalendarDate, today: CalendarDate): boolean {
  //@ ensures \result === true
  return !birthdateAccepted(birth, today) || (ageOnDate(birth, today) >= 0 && ageOnDate(birth, today) <= 120);
}

/** Story: Decide what my assistant can do / The signup form takes the birthday and counts the age on the Clock date (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawLeapDayOnlyInLeapYears(year: number): boolean {
  //@ ensures \result === true
  return !(year >= 1 && year <= 9999) || calendarDateExists(({ year: year, month: 2, day: 29 } as CalendarDate)) === isLeapYear(year);
}

/** Story: Decide what my assistant can do / The signup form takes the birthday and counts the age on the Clock date (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawLeapDayBirthdayCountsFromMarchFirst(year: number): boolean {
  //@ ensures \result === true
  return ageOnDate(({ year: year, month: 2, day: 29 } as CalendarDate), ({ year: exact_authorizationPages(year + 1), month: 2, day: 28 } as CalendarDate)) === 0 && ageOnDate(({ year: year, month: 2, day: 29 } as CalendarDate), ({ year: exact_authorizationPages(year + 1), month: 3, day: 1 } as CalendarDate)) === 1;
}

/** Story: Decide what my assistant can do / Each scope shows as one short sentence, never as its scope name (spec/authorizationPages.md) @throws {never} */
//@ pure
export function scopeName(scope: Scope): string {
  return scope === "AppsRead" ? "apps:read" : (scope === "MembershipRead" ? "membership:read" : (scope === "ProfileRead" ? "profile:read" : (scope === "PhotosUse" ? "photos:use" : "profile:write")));
}

/** Story: Decide what my assistant can do / Each scope shows as one short sentence, never as its scope name (spec/authorizationPages.md) @throws {never} */
//@ pure
export function scopeText(scope: Scope): string {
  return scope === "AppsRead" ? "See which Network apps are available" : (scope === "MembershipRead" ? "Read your membership status and new updates" : (scope === "ProfileRead" ? "Read the profile you saved for this app and what this app finds for you" : (scope === "PhotosUse" ? "See your slop.date photo list (numbers, names, days, who has each) and ask to send one. It never sees the photos, and you confirm each send on your phone." : "Save your profile, prepare signup details, and pause or turn back on what this app finds for you (including tags, work modes, and draft-only local exchange listings that are never auto-published)")));
}

/** Story: Decide what my assistant can do / Each scope shows as one short sentence, never as its scope name (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawScopeTextIsNotTheScopeName(scope: Scope): boolean {
  //@ ensures \result === true
  return scopeText(scope) !== scopeName(scope);
}

/** Story: Decide what my assistant can do / Each scope shows as one short sentence, never as its scope name (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawPhotosScopeIsNeverDefault(scope: Scope): boolean {
  //@ ensures \result === true
  return !defaultScopes.includes(scope) || scope !== "PhotosUse";
}

/** Story: Decide what my assistant can do / Each scope shows as one short sentence, never as its scope name (spec/authorizationPages.md) @throws {never} */
//@ pure
export function scopeOfferedOn(scope: Scope, loveHost: boolean): boolean {
  return scope !== "PhotosUse" || loveHost;
}

/** Story: Decide what my assistant can do / Each scope shows as one short sentence, never as its scope name (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawPhotosScopeOnlyOnLove(scope: Scope, loveHost: boolean): boolean {
  //@ ensures \result === true
  return !(scope === "PhotosUse" && scopeOfferedOn(scope, loveHost)) || loveHost;
}

/** Story: Decide what my assistant can do / Each scope shows as one short sentence, never as its scope name (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawLoveOffersEveryScope(scope: Scope): boolean {
  //@ ensures \result === true
  return scopeOfferedOn(scope, true);
}

/** Story: Decide what my assistant can do / Each scope shows as one short sentence, never as its scope name (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawDefaultScopesOfferedEverywhere(scope: Scope, loveHost: boolean): boolean {
  //@ ensures \result === true
  return !defaultScopes.includes(scope) || scopeOfferedOn(scope, loveHost);
}

/** Story: Decide what my assistant can do / Only Allow on a consent page returns a code to the assistant (spec/authorizationPages.md) @throws {never} */
//@ pure
export function isApproveReply(reply: Reply): boolean {
  return reply === "ReplyApproved" || reply === "ReplyConsentRetry" || reply === "ReplyConnectAgain" || reply === "ReplyExpired" || reply === "ReplyNotAllowed" || reply === "ReplyNotAvailable";
}

/** Story: Decide what my assistant can do / Only Allow on a consent page returns a code to the assistant (spec/authorizationPages.md) @throws {never} */
//@ pure
export function canApprove(page: AuthPage, reply: Reply): boolean {
  return isConsentView(page.view) && isApproveReply(reply);
}

/** Story: Decide what my assistant can do / Only Allow on a consent page returns a code to the assistant (spec/authorizationPages.md) @throws {never} */
//@ pure
export function approve(page: AuthPage, reply: Reply): AuthPage {
  //@ ensures (inv(page) && canApprove(page, reply)) ==> alwaysSecurityCheckOnlyOnPhonePage(\result)
  //@ ensures (inv(page) && canApprove(page, reply)) ==> alwaysFieldErrorStaysOnItsPage(\result)
  //@ ensures (inv(page) && canApprove(page, reply)) ==> alwaysCodePageFollowsSentCode(\result)
  //@ ensures (inv(page) && canApprove(page, reply)) ==> alwaysSignupFollowsConsent(\result)
  //@ ensures (inv(page) && canApprove(page, reply)) ==> alwaysConsentPageIsRecorded(\result)
  //@ ensures (inv(page) && canApprove(page, reply)) ==> alwaysApprovalFollowsConsent(\result)
  //@ ensures (inv(page) && canApprove(page, reply)) ==> stepPhoneSubmitNeedsSolvedCheck(page, "approve", \result)
  //@ ensures (inv(page) && canApprove(page, reply)) ==> stepCodePageOnlyAfterPhoneSubmit(page, "approve", \result)
  //@ ensures (inv(page) && canApprove(page, reply)) ==> stepSignupNeverApproves(page, "approve", \result)
  //@ ensures (inv(page) && canApprove(page, reply)) ==> stepApprovalOnlyByAllow(page, "approve", \result)
  //@ ensures (inv(page) && canApprove(page, reply)) ==> stepConsentNeedsKnownPerson(page, "approve", \result)
  //@ ensures (inv(page) && canApprove(page, reply)) ==> stepFinalViewsStay(page, \result)
  return showReply(reply, page);
}

/** Story: Decide what my assistant can do / Only Allow on a consent page returns a code to the assistant (spec/authorizationPages.md) @throws {never} */
//@ pure
export function alwaysConsentPageIsRecorded(page: AuthPage): boolean {
  return !isConsentView(page.view) || page.consentSeen;
}

/** Story: Decide what my assistant can do / Only Allow on a consent page returns a code to the assistant (spec/authorizationPages.md) @throws {never} */
//@ pure
export function alwaysApprovalFollowsConsent(page: AuthPage): boolean {
  return page.approved === (page.view === "ApprovedView") && (!page.approved || page.consentSeen);
}

/** Story: Decide what my assistant can do / Only Allow on a consent page returns a code to the assistant (spec/authorizationPages.md) @throws {never} */
//@ pure
export function stepApprovalOnlyByAllow(before: AuthPage, via: string, after: AuthPage): boolean {
  return !(after.view === "ApprovedView" && before.view !== "ApprovedView") || (via === "approve" && isConsentView(before.view));
}

/** Story: Decide what my assistant can do / Only Allow on a consent page returns a code to the assistant (spec/authorizationPages.md) @throws {never} */
//@ pure
export function stepConsentNeedsKnownPerson(before: AuthPage, via: string, after: AuthPage): boolean {
  return !(isConsentView(after.view) && !isConsentView(before.view)) || ((via === "openPage" && before.view === "Opening") || (via === "returnFromCloud" && before.view === "CloudView") || (via === "retryConnection" && before.view === "PleaseRetryView") || (via === "submitCode" && before.view === "CodeView") || ((via === "submitSignup" || via === "leaveSignup") && before.view === "SignupView" && before.consentSeen));
}

/** Story: Decide what my assistant can do / Cancel or Don't allow returns to the assistant with a refusal (spec/authorizationPages.md) @throws {never} */
//@ pure
export function isCancelReply(reply: Reply): boolean {
  return reply === "ReplyDeclined" || reply === "ReplyExpired" || reply === "ReplyNotAllowed" || reply === "ReplyNotAvailable";
}

/** Story: Decide what my assistant can do / Cancel or Don't allow returns to the assistant with a refusal (spec/authorizationPages.md) @throws {never} */
//@ pure
export function canCancelRequest(page: AuthPage, reply: Reply): boolean {
  return (offersFor(page.view).cancel || offersFor(page.view).dontAllow) && isCancelReply(reply);
}

/** Story: Decide what my assistant can do / Cancel or Don't allow returns to the assistant with a refusal (spec/authorizationPages.md) @throws {never} */
//@ pure
export function cancelRequest(page: AuthPage, reply: Reply): AuthPage {
  //@ ensures (inv(page) && canCancelRequest(page, reply)) ==> alwaysSecurityCheckOnlyOnPhonePage(\result)
  //@ ensures (inv(page) && canCancelRequest(page, reply)) ==> alwaysFieldErrorStaysOnItsPage(\result)
  //@ ensures (inv(page) && canCancelRequest(page, reply)) ==> alwaysCodePageFollowsSentCode(\result)
  //@ ensures (inv(page) && canCancelRequest(page, reply)) ==> alwaysSignupFollowsConsent(\result)
  //@ ensures (inv(page) && canCancelRequest(page, reply)) ==> alwaysConsentPageIsRecorded(\result)
  //@ ensures (inv(page) && canCancelRequest(page, reply)) ==> alwaysApprovalFollowsConsent(\result)
  //@ ensures (inv(page) && canCancelRequest(page, reply)) ==> stepPhoneSubmitNeedsSolvedCheck(page, "cancelRequest", \result)
  //@ ensures (inv(page) && canCancelRequest(page, reply)) ==> stepCodePageOnlyAfterPhoneSubmit(page, "cancelRequest", \result)
  //@ ensures (inv(page) && canCancelRequest(page, reply)) ==> stepSignupNeverApproves(page, "cancelRequest", \result)
  //@ ensures (inv(page) && canCancelRequest(page, reply)) ==> stepApprovalOnlyByAllow(page, "cancelRequest", \result)
  //@ ensures (inv(page) && canCancelRequest(page, reply)) ==> stepConsentNeedsKnownPerson(page, "cancelRequest", \result)
  //@ ensures (inv(page) && canCancelRequest(page, reply)) ==> stepFinalViewsStay(page, \result)
  return showReply(reply, page);
}

/** Story: Understand a page that stops the connection / A message page shows no credential field and at most a retry link (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawMessagePagesShowNoCredentialField(view: AuthView): boolean {
  //@ ensures \result === true
  return !isMessageView(view) || (!showsPhoneField(view) && !showsCodeField(view) && equal_authorizationPages(offersFor(view), ({ ...noOffers, retryLink: view === "PleaseRetryView" } as Offers)));
}

/** Story: Understand a page that stops the connection / A message page shows no credential field and at most a retry link (spec/authorizationPages.md) @throws {never} */
//@ pure
export function stepFinalViewsStay(before: AuthPage, after: AuthPage): boolean {
  return !isFinal(before.view) || after.view === before.view;
}

/** Story: Understand a page that stops the connection / Every page shows the brand mark and the legal links (spec/authorizationPages.md) @throws {never} */
//@ pure
export function chromeFor(view: AuthView): PageChrome {
  return { brandMark: rendersPage(view), legalLinks: rendersPage(view) };
}

/** Story: Understand a page that stops the connection / Every page shows the brand mark and the legal links (spec/authorizationPages.md) @throws {never} */
//@ pure
export function lawEveryPageShowsBrandAndLegalLinks(view: AuthView): boolean {
  //@ ensures \result === true
  return !rendersPage(view) || (chromeFor(view).brandMark && chromeFor(view).legalLinks);
}

/** Story: Understand a page that stops the connection / Each page and each outcome can occur (spec/authorizationPages.md) @throws {never} */
//@ pure
export function sometimesApproved(page: AuthPage): boolean {
  return page.view === "ApprovedView";
}

/** Story: Understand a page that stops the connection / Each page and each outcome can occur (spec/authorizationPages.md) @throws {never} */
//@ pure
export function sometimesDeclined(page: AuthPage): boolean {
  return page.view === "DeclinedView";
}

/** Story: Understand a page that stops the connection / Each page and each outcome can occur (spec/authorizationPages.md) @throws {never} */
//@ pure
export function sometimesConsentRetry(page: AuthPage): boolean {
  return page.view === "ConsentRetryView";
}

/** Story: Understand a page that stops the connection / Each page and each outcome can occur (spec/authorizationPages.md) @throws {never} */
//@ pure
export function sometimesCloudSignIn(page: AuthPage): boolean {
  return page.view === "CloudView";
}

/** Story: Understand a page that stops the connection / Each page and each outcome can occur (spec/authorizationPages.md) @throws {never} */
//@ pure
export function sometimesCodeRejected(page: AuthPage): boolean {
  return page.view === "CodeView" && page.fieldError === "CodeNotAccepted";
}

/** Story: Understand a page that stops the connection / Each page and each outcome can occur (spec/authorizationPages.md) @throws {never} */
//@ pure
export function sometimesCodeResent(page: AuthPage): boolean {
  return page.view === "CodeView" && page.fieldError === "CodeResent";
}

/** Story: Understand a page that stops the connection / Each page and each outcome can occur (spec/authorizationPages.md) @throws {never} */
//@ pure
export function sometimesCodeResendRateLimited(page: AuthPage): boolean {
  return page.view === "CodeView" && page.fieldError === "CodeResendRateLimited";
}

/** Story: Understand a page that stops the connection / Each page and each outcome can occur (spec/authorizationPages.md) @throws {never} */
//@ pure
export function sometimesCodeResendFailed(page: AuthPage): boolean {
  return page.view === "CodeView" && page.fieldError === "CodeResendFailed";
}

/** Story: Understand a page that stops the connection / Each page and each outcome can occur (spec/authorizationPages.md) @throws {never} */
//@ pure
export function sometimesChangedPhone(page: AuthPage): boolean {
  return page.view === "PhoneView" && page.phoneChanged && !page.codeSent;
}

/** Story: Understand a page that stops the connection / Each page and each outcome can occur (spec/authorizationPages.md) @throws {never} */
//@ pure
export function sometimesCheckRejected(page: AuthPage): boolean {
  return page.view === "PhoneView" && page.fieldError === "CheckNotPassed";
}

/** Story: Understand a page that stops the connection / Each page and each outcome can occur (spec/authorizationPages.md) @throws {never} */
//@ pure
export function sometimesCheckExpired(page: AuthPage): boolean {
  return page.securityCheck === "CheckExpired";
}

/** Story: Understand a page that stops the connection / Each page and each outcome can occur (spec/authorizationPages.md) @throws {never} */
//@ pure
export function sometimesTooManyCodes(page: AuthPage): boolean {
  return page.fieldError === "CodesRateLimited";
}

/** Story: Understand a page that stops the connection / Each page and each outcome can occur (spec/authorizationPages.md) @throws {never} */
//@ pure
export function sometimesPhoneRejected(page: AuthPage): boolean {
  return page.fieldError === "PhoneNotValid";
}

/** Story: Understand a page that stops the connection / Each page and each outcome can occur (spec/authorizationPages.md) @throws {never} */
//@ pure
export function sometimesSendFailed(page: AuthPage): boolean {
  return page.fieldError === "CodeSendFailed";
}

/** Story: Understand a page that stops the connection / Each page and each outcome can occur (spec/authorizationPages.md) @throws {never} */
//@ pure
export function sometimesConsentAfterCode(page: AuthPage): boolean {
  return page.view === "ConsentView" && page.codeSent;
}

/** Story: Understand a page that stops the connection / Each page and each outcome can occur (spec/authorizationPages.md) @throws {never} */
//@ pure
export function sometimesLinkInvalid(page: AuthPage): boolean {
  return page.view === "LinkInvalidView";
}

/** Story: Understand a page that stops the connection / Each page and each outcome can occur (spec/authorizationPages.md) @throws {never} */
//@ pure
export function sometimesTooManyTries(page: AuthPage): boolean {
  return page.view === "TooManyTriesView";
}

/** Story: Understand a page that stops the connection / Each page and each outcome can occur (spec/authorizationPages.md) @throws {never} */
//@ pure
export function sometimesNotAvailable(page: AuthPage): boolean {
  return page.view === "NotAvailableView";
}

/** Story: Understand a page that stops the connection / Each page and each outcome can occur (spec/authorizationPages.md) @throws {never} */
//@ pure
export function sometimesPageExpired(page: AuthPage): boolean {
  return page.view === "PageExpiredView";
}

/** Story: Understand a page that stops the connection / Each page and each outcome can occur (spec/authorizationPages.md) @throws {never} */
//@ pure
export function sometimesAlreadySignedIn(page: AuthPage): boolean {
  return page.view === "AlreadySignedInView";
}

/** Story: Understand a page that stops the connection / Each page and each outcome can occur (spec/authorizationPages.md) @throws {never} */
//@ pure
export function sometimesCheckNumber(page: AuthPage): boolean {
  return page.view === "CheckNumberView";
}

/** Story: Understand a page that stops the connection / Each page and each outcome can occur (spec/authorizationPages.md) @throws {never} */
//@ pure
export function sometimesConnectAgain(page: AuthPage): boolean {
  return page.view === "ConnectAgainView";
}

/** Story: Understand a page that stops the connection / Each page and each outcome can occur (spec/authorizationPages.md) @throws {never} */
//@ pure
export function sometimesPleaseRetry(page: AuthPage): boolean {
  return page.view === "PleaseRetryView";
}

/** Story: Understand a page that stops the connection / Each page and each outcome can occur (spec/authorizationPages.md) @throws {never} */
//@ pure
export function sometimesSignInUnavailable(page: AuthPage): boolean {
  return page.view === "SignInUnavailableView";
}

/** Story: Understand a page that stops the connection / Each page and each outcome can occur (spec/authorizationPages.md) @throws {never} */
//@ pure
export function sometimesNotAllowed(page: AuthPage): boolean {
  return page.view === "NotAllowedView";
}

function adapter_field_authorizationPages(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: AuthPage, event: Event): boolean {
  if (event.type === "openPage") return canOpenPage(current, event.reply);
  if (event.type === "returnFromCloud") return canReturnFromCloud(current, event.reply);
  if (event.type === "retryConnection") return canRetryConnection(current, event.reply);
  if (event.type === "solveCheck") return canSolveCheck(current);
  if (event.type === "expireCheck") return canExpireCheck(current);
  if (event.type === "submitPhone") return canSubmitPhone(current, event.reply);
  if (event.type === "submitCode") return canSubmitCode(current, event.reply);
  if (event.type === "resendCode") return canResendCode(current, event.reply);
  if (event.type === "changePhone") return canChangePhone(current, event.reply);
  if (event.type === "openSignup") return canOpenSignup(current, event.reply);
  if (event.type === "submitSignup") return canSubmitSignup(current, event.reply);
  if (event.type === "leaveSignup") return canLeaveSignup(current, event.reply);
  if (event.type === "approve") return canApprove(current, event.reply);
  if (event.type === "cancelRequest") return canCancelRequest(current, event.reply);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: AuthPage, event: Event): AuthPage {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "openPage") return canOpenPage(current, event.reply) ? openPage(current, event.reply, event.turnstileOn) : current;
  if (event.type === "returnFromCloud") return canReturnFromCloud(current, event.reply) ? returnFromCloud(current, event.reply) : current;
  if (event.type === "retryConnection") return canRetryConnection(current, event.reply) ? retryConnection(current, event.reply) : current;
  if (event.type === "solveCheck") return canSolveCheck(current) ? solveCheck(current) : current;
  if (event.type === "expireCheck") return canExpireCheck(current) ? expireCheck(current) : current;
  if (event.type === "submitPhone") return canSubmitPhone(current, event.reply) ? submitPhone(current, event.reply) : current;
  if (event.type === "submitCode") return canSubmitCode(current, event.reply) ? submitCode(current, event.reply) : current;
  if (event.type === "resendCode") return canResendCode(current, event.reply) ? resendCode(current, event.reply) : current;
  if (event.type === "changePhone") return canChangePhone(current, event.reply) ? changePhone(current, event.reply) : current;
  if (event.type === "openSignup") return canOpenSignup(current, event.reply) ? openSignup(current, event.reply) : current;
  if (event.type === "submitSignup") return canSubmitSignup(current, event.reply) ? submitSignup(current, event.reply) : current;
  if (event.type === "leaveSignup") return canLeaveSignup(current, event.reply) ? leaveSignup(current, event.reply) : current;
  if (event.type === "approve") return canApprove(current, event.reply) ? approve(current, event.reply) : current;
  if (event.type === "cancelRequest") return canCancelRequest(current, event.reply) ? cancelRequest(current, event.reply) : current;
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
    if (type === "openPage") { const r0 = Object.hasOwn(raw, "reply") ? raw["reply"] : undefined; const p0 = (r0 === "ReplyPhone" || r0 === "ReplyCode" || r0 === "ReplyConsent" || r0 === "ReplyConsentRetry" || r0 === "ReplyCloud" || r0 === "ReplyApproved" || r0 === "ReplyDeclined" || r0 === "ReplyCheckFailed" || r0 === "ReplyPhoneInvalid" || r0 === "ReplyTooManyCodes" || r0 === "ReplySendUnavailable" || r0 === "ReplyCodeRejected" || r0 === "ReplyCodeResent" || r0 === "ReplyCodeResendRateLimited" || r0 === "ReplyCodeResendFailed" || r0 === "ReplyLinkInvalid" || r0 === "ReplyTooManyTries" || r0 === "ReplyNotAvailable" || r0 === "ReplyExpired" || r0 === "ReplyAlreadySignedIn" || r0 === "ReplyCheckNumber" || r0 === "ReplyConnectAgain" || r0 === "ReplyRetryLater" || r0 === "ReplySignInUnavailable" || r0 === "ReplyNotAllowed" || r0 === "ReplySignupForm" || r0 === "ReplySignupRefused" || r0 === "ReplySignupUnavailable") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "turnstileOn") ? raw["turnstileOn"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "openPage", reply: p0, turnstileOn: p1 }; }
    if (type === "returnFromCloud") { const r0 = Object.hasOwn(raw, "reply") ? raw["reply"] : undefined; const p0 = (r0 === "ReplyPhone" || r0 === "ReplyCode" || r0 === "ReplyConsent" || r0 === "ReplyConsentRetry" || r0 === "ReplyCloud" || r0 === "ReplyApproved" || r0 === "ReplyDeclined" || r0 === "ReplyCheckFailed" || r0 === "ReplyPhoneInvalid" || r0 === "ReplyTooManyCodes" || r0 === "ReplySendUnavailable" || r0 === "ReplyCodeRejected" || r0 === "ReplyCodeResent" || r0 === "ReplyCodeResendRateLimited" || r0 === "ReplyCodeResendFailed" || r0 === "ReplyLinkInvalid" || r0 === "ReplyTooManyTries" || r0 === "ReplyNotAvailable" || r0 === "ReplyExpired" || r0 === "ReplyAlreadySignedIn" || r0 === "ReplyCheckNumber" || r0 === "ReplyConnectAgain" || r0 === "ReplyRetryLater" || r0 === "ReplySignInUnavailable" || r0 === "ReplyNotAllowed" || r0 === "ReplySignupForm" || r0 === "ReplySignupRefused" || r0 === "ReplySignupUnavailable") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "returnFromCloud", reply: p0 }; }
    if (type === "retryConnection") { const r0 = Object.hasOwn(raw, "reply") ? raw["reply"] : undefined; const p0 = (r0 === "ReplyPhone" || r0 === "ReplyCode" || r0 === "ReplyConsent" || r0 === "ReplyConsentRetry" || r0 === "ReplyCloud" || r0 === "ReplyApproved" || r0 === "ReplyDeclined" || r0 === "ReplyCheckFailed" || r0 === "ReplyPhoneInvalid" || r0 === "ReplyTooManyCodes" || r0 === "ReplySendUnavailable" || r0 === "ReplyCodeRejected" || r0 === "ReplyCodeResent" || r0 === "ReplyCodeResendRateLimited" || r0 === "ReplyCodeResendFailed" || r0 === "ReplyLinkInvalid" || r0 === "ReplyTooManyTries" || r0 === "ReplyNotAvailable" || r0 === "ReplyExpired" || r0 === "ReplyAlreadySignedIn" || r0 === "ReplyCheckNumber" || r0 === "ReplyConnectAgain" || r0 === "ReplyRetryLater" || r0 === "ReplySignInUnavailable" || r0 === "ReplyNotAllowed" || r0 === "ReplySignupForm" || r0 === "ReplySignupRefused" || r0 === "ReplySignupUnavailable") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "retryConnection", reply: p0 }; }
    if (type === "solveCheck") return { type: "solveCheck" };
    if (type === "expireCheck") return { type: "expireCheck" };
    if (type === "submitPhone") { const r0 = Object.hasOwn(raw, "reply") ? raw["reply"] : undefined; const p0 = (r0 === "ReplyPhone" || r0 === "ReplyCode" || r0 === "ReplyConsent" || r0 === "ReplyConsentRetry" || r0 === "ReplyCloud" || r0 === "ReplyApproved" || r0 === "ReplyDeclined" || r0 === "ReplyCheckFailed" || r0 === "ReplyPhoneInvalid" || r0 === "ReplyTooManyCodes" || r0 === "ReplySendUnavailable" || r0 === "ReplyCodeRejected" || r0 === "ReplyCodeResent" || r0 === "ReplyCodeResendRateLimited" || r0 === "ReplyCodeResendFailed" || r0 === "ReplyLinkInvalid" || r0 === "ReplyTooManyTries" || r0 === "ReplyNotAvailable" || r0 === "ReplyExpired" || r0 === "ReplyAlreadySignedIn" || r0 === "ReplyCheckNumber" || r0 === "ReplyConnectAgain" || r0 === "ReplyRetryLater" || r0 === "ReplySignInUnavailable" || r0 === "ReplyNotAllowed" || r0 === "ReplySignupForm" || r0 === "ReplySignupRefused" || r0 === "ReplySignupUnavailable") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "submitPhone", reply: p0 }; }
    if (type === "submitCode") { const r0 = Object.hasOwn(raw, "reply") ? raw["reply"] : undefined; const p0 = (r0 === "ReplyPhone" || r0 === "ReplyCode" || r0 === "ReplyConsent" || r0 === "ReplyConsentRetry" || r0 === "ReplyCloud" || r0 === "ReplyApproved" || r0 === "ReplyDeclined" || r0 === "ReplyCheckFailed" || r0 === "ReplyPhoneInvalid" || r0 === "ReplyTooManyCodes" || r0 === "ReplySendUnavailable" || r0 === "ReplyCodeRejected" || r0 === "ReplyCodeResent" || r0 === "ReplyCodeResendRateLimited" || r0 === "ReplyCodeResendFailed" || r0 === "ReplyLinkInvalid" || r0 === "ReplyTooManyTries" || r0 === "ReplyNotAvailable" || r0 === "ReplyExpired" || r0 === "ReplyAlreadySignedIn" || r0 === "ReplyCheckNumber" || r0 === "ReplyConnectAgain" || r0 === "ReplyRetryLater" || r0 === "ReplySignInUnavailable" || r0 === "ReplyNotAllowed" || r0 === "ReplySignupForm" || r0 === "ReplySignupRefused" || r0 === "ReplySignupUnavailable") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "submitCode", reply: p0 }; }
    if (type === "resendCode") { const r0 = Object.hasOwn(raw, "reply") ? raw["reply"] : undefined; const p0 = (r0 === "ReplyPhone" || r0 === "ReplyCode" || r0 === "ReplyConsent" || r0 === "ReplyConsentRetry" || r0 === "ReplyCloud" || r0 === "ReplyApproved" || r0 === "ReplyDeclined" || r0 === "ReplyCheckFailed" || r0 === "ReplyPhoneInvalid" || r0 === "ReplyTooManyCodes" || r0 === "ReplySendUnavailable" || r0 === "ReplyCodeRejected" || r0 === "ReplyCodeResent" || r0 === "ReplyCodeResendRateLimited" || r0 === "ReplyCodeResendFailed" || r0 === "ReplyLinkInvalid" || r0 === "ReplyTooManyTries" || r0 === "ReplyNotAvailable" || r0 === "ReplyExpired" || r0 === "ReplyAlreadySignedIn" || r0 === "ReplyCheckNumber" || r0 === "ReplyConnectAgain" || r0 === "ReplyRetryLater" || r0 === "ReplySignInUnavailable" || r0 === "ReplyNotAllowed" || r0 === "ReplySignupForm" || r0 === "ReplySignupRefused" || r0 === "ReplySignupUnavailable") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "resendCode", reply: p0 }; }
    if (type === "changePhone") { const r0 = Object.hasOwn(raw, "reply") ? raw["reply"] : undefined; const p0 = (r0 === "ReplyPhone" || r0 === "ReplyCode" || r0 === "ReplyConsent" || r0 === "ReplyConsentRetry" || r0 === "ReplyCloud" || r0 === "ReplyApproved" || r0 === "ReplyDeclined" || r0 === "ReplyCheckFailed" || r0 === "ReplyPhoneInvalid" || r0 === "ReplyTooManyCodes" || r0 === "ReplySendUnavailable" || r0 === "ReplyCodeRejected" || r0 === "ReplyCodeResent" || r0 === "ReplyCodeResendRateLimited" || r0 === "ReplyCodeResendFailed" || r0 === "ReplyLinkInvalid" || r0 === "ReplyTooManyTries" || r0 === "ReplyNotAvailable" || r0 === "ReplyExpired" || r0 === "ReplyAlreadySignedIn" || r0 === "ReplyCheckNumber" || r0 === "ReplyConnectAgain" || r0 === "ReplyRetryLater" || r0 === "ReplySignInUnavailable" || r0 === "ReplyNotAllowed" || r0 === "ReplySignupForm" || r0 === "ReplySignupRefused" || r0 === "ReplySignupUnavailable") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "changePhone", reply: p0 }; }
    if (type === "openSignup") { const r0 = Object.hasOwn(raw, "reply") ? raw["reply"] : undefined; const p0 = (r0 === "ReplyPhone" || r0 === "ReplyCode" || r0 === "ReplyConsent" || r0 === "ReplyConsentRetry" || r0 === "ReplyCloud" || r0 === "ReplyApproved" || r0 === "ReplyDeclined" || r0 === "ReplyCheckFailed" || r0 === "ReplyPhoneInvalid" || r0 === "ReplyTooManyCodes" || r0 === "ReplySendUnavailable" || r0 === "ReplyCodeRejected" || r0 === "ReplyCodeResent" || r0 === "ReplyCodeResendRateLimited" || r0 === "ReplyCodeResendFailed" || r0 === "ReplyLinkInvalid" || r0 === "ReplyTooManyTries" || r0 === "ReplyNotAvailable" || r0 === "ReplyExpired" || r0 === "ReplyAlreadySignedIn" || r0 === "ReplyCheckNumber" || r0 === "ReplyConnectAgain" || r0 === "ReplyRetryLater" || r0 === "ReplySignInUnavailable" || r0 === "ReplyNotAllowed" || r0 === "ReplySignupForm" || r0 === "ReplySignupRefused" || r0 === "ReplySignupUnavailable") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "openSignup", reply: p0 }; }
    if (type === "submitSignup") { const r0 = Object.hasOwn(raw, "reply") ? raw["reply"] : undefined; const p0 = (r0 === "ReplyPhone" || r0 === "ReplyCode" || r0 === "ReplyConsent" || r0 === "ReplyConsentRetry" || r0 === "ReplyCloud" || r0 === "ReplyApproved" || r0 === "ReplyDeclined" || r0 === "ReplyCheckFailed" || r0 === "ReplyPhoneInvalid" || r0 === "ReplyTooManyCodes" || r0 === "ReplySendUnavailable" || r0 === "ReplyCodeRejected" || r0 === "ReplyCodeResent" || r0 === "ReplyCodeResendRateLimited" || r0 === "ReplyCodeResendFailed" || r0 === "ReplyLinkInvalid" || r0 === "ReplyTooManyTries" || r0 === "ReplyNotAvailable" || r0 === "ReplyExpired" || r0 === "ReplyAlreadySignedIn" || r0 === "ReplyCheckNumber" || r0 === "ReplyConnectAgain" || r0 === "ReplyRetryLater" || r0 === "ReplySignInUnavailable" || r0 === "ReplyNotAllowed" || r0 === "ReplySignupForm" || r0 === "ReplySignupRefused" || r0 === "ReplySignupUnavailable") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "submitSignup", reply: p0 }; }
    if (type === "leaveSignup") { const r0 = Object.hasOwn(raw, "reply") ? raw["reply"] : undefined; const p0 = (r0 === "ReplyPhone" || r0 === "ReplyCode" || r0 === "ReplyConsent" || r0 === "ReplyConsentRetry" || r0 === "ReplyCloud" || r0 === "ReplyApproved" || r0 === "ReplyDeclined" || r0 === "ReplyCheckFailed" || r0 === "ReplyPhoneInvalid" || r0 === "ReplyTooManyCodes" || r0 === "ReplySendUnavailable" || r0 === "ReplyCodeRejected" || r0 === "ReplyCodeResent" || r0 === "ReplyCodeResendRateLimited" || r0 === "ReplyCodeResendFailed" || r0 === "ReplyLinkInvalid" || r0 === "ReplyTooManyTries" || r0 === "ReplyNotAvailable" || r0 === "ReplyExpired" || r0 === "ReplyAlreadySignedIn" || r0 === "ReplyCheckNumber" || r0 === "ReplyConnectAgain" || r0 === "ReplyRetryLater" || r0 === "ReplySignInUnavailable" || r0 === "ReplyNotAllowed" || r0 === "ReplySignupForm" || r0 === "ReplySignupRefused" || r0 === "ReplySignupUnavailable") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "leaveSignup", reply: p0 }; }
    if (type === "approve") { const r0 = Object.hasOwn(raw, "reply") ? raw["reply"] : undefined; const p0 = (r0 === "ReplyPhone" || r0 === "ReplyCode" || r0 === "ReplyConsent" || r0 === "ReplyConsentRetry" || r0 === "ReplyCloud" || r0 === "ReplyApproved" || r0 === "ReplyDeclined" || r0 === "ReplyCheckFailed" || r0 === "ReplyPhoneInvalid" || r0 === "ReplyTooManyCodes" || r0 === "ReplySendUnavailable" || r0 === "ReplyCodeRejected" || r0 === "ReplyCodeResent" || r0 === "ReplyCodeResendRateLimited" || r0 === "ReplyCodeResendFailed" || r0 === "ReplyLinkInvalid" || r0 === "ReplyTooManyTries" || r0 === "ReplyNotAvailable" || r0 === "ReplyExpired" || r0 === "ReplyAlreadySignedIn" || r0 === "ReplyCheckNumber" || r0 === "ReplyConnectAgain" || r0 === "ReplyRetryLater" || r0 === "ReplySignInUnavailable" || r0 === "ReplyNotAllowed" || r0 === "ReplySignupForm" || r0 === "ReplySignupRefused" || r0 === "ReplySignupUnavailable") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "approve", reply: p0 }; }
    if (type === "cancelRequest") { const r0 = Object.hasOwn(raw, "reply") ? raw["reply"] : undefined; const p0 = (r0 === "ReplyPhone" || r0 === "ReplyCode" || r0 === "ReplyConsent" || r0 === "ReplyConsentRetry" || r0 === "ReplyCloud" || r0 === "ReplyApproved" || r0 === "ReplyDeclined" || r0 === "ReplyCheckFailed" || r0 === "ReplyPhoneInvalid" || r0 === "ReplyTooManyCodes" || r0 === "ReplySendUnavailable" || r0 === "ReplyCodeRejected" || r0 === "ReplyCodeResent" || r0 === "ReplyCodeResendRateLimited" || r0 === "ReplyCodeResendFailed" || r0 === "ReplyLinkInvalid" || r0 === "ReplyTooManyTries" || r0 === "ReplyNotAvailable" || r0 === "ReplyExpired" || r0 === "ReplyAlreadySignedIn" || r0 === "ReplyCheckNumber" || r0 === "ReplyConnectAgain" || r0 === "ReplyRetryLater" || r0 === "ReplySignInUnavailable" || r0 === "ReplyNotAllowed" || r0 === "ReplySignupForm" || r0 === "ReplySignupRefused" || r0 === "ReplySignupUnavailable") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "cancelRequest", reply: p0 }; }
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
export function parseState(x: unknown): AuthPage | undefined {
  try {
    const parse_AuthPage = (v: unknown): AuthPage | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 8) return undefined; const f0_r0 = adapter_field_authorizationPages(o0, "view"); const f0_v0 = (f0_r0 === "Opening" || f0_r0 === "PhoneView" || f0_r0 === "CodeView" || f0_r0 === "ConsentView" || f0_r0 === "ConsentRetryView" || f0_r0 === "CloudView" || f0_r0 === "ApprovedView" || f0_r0 === "DeclinedView" || f0_r0 === "LinkInvalidView" || f0_r0 === "TooManyTriesView" || f0_r0 === "NotAvailableView" || f0_r0 === "PageExpiredView" || f0_r0 === "AlreadySignedInView" || f0_r0 === "CheckNumberView" || f0_r0 === "ConnectAgainView" || f0_r0 === "PleaseRetryView" || f0_r0 === "SignupUnavailableView" || f0_r0 === "SignInUnavailableView" || f0_r0 === "NotAllowedView" || f0_r0 === "SignupView") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_authorizationPages(o0, "fieldError"); const f0_v1 = (f0_r1 === "NoFieldError" || f0_r1 === "CheckNotPassed" || f0_r1 === "PhoneNotValid" || f0_r1 === "CodesRateLimited" || f0_r1 === "CodeSendFailed" || f0_r1 === "CodeNotAccepted" || f0_r1 === "CodeResent" || f0_r1 === "CodeResendRateLimited" || f0_r1 === "CodeResendFailed") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_authorizationPages(o0, "securityCheck"); const f0_v2 = (f0_r2 === "CheckOff" || f0_r2 === "CheckWaiting" || f0_r2 === "CheckSolved" || f0_r2 === "CheckExpired") ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_authorizationPages(o0, "turnstileOn"); const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_authorizationPages(o0, "codeSent"); const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_authorizationPages(o0, "phoneChanged"); const f0_v5 = typeof f0_r5 === "boolean" ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = adapter_field_authorizationPages(o0, "consentSeen"); const f0_v6 = typeof f0_r6 === "boolean" ? f0_r6 : undefined; if (f0_v6 === undefined) return undefined; const f0_r7 = adapter_field_authorizationPages(o0, "approved"); const f0_v7 = typeof f0_r7 === "boolean" ? f0_r7 : undefined; if (f0_v7 === undefined) return undefined; return { view: f0_v0, fieldError: f0_v1, securityCheck: f0_v2, turnstileOn: f0_v3, codeSent: f0_v4, phoneChanged: f0_v5, consentSeen: f0_v6, approved: f0_v7 }; };
    const parsed: AuthPage | undefined = parse_AuthPage(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): AuthPage {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_authorizationPages(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}

/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set). @throws {never} */
export function equal_authorizationPages(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equal_authorizationPages(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => Object.hasOwn(b, k) && equal_authorizationPages((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** Whole-number division as Quint does it: towards zero. */
//@ pure
export function quotient_authorizationPages(a: number, b: number): number {
  //@ requires b !== 0
  if (b === 0) throw new RangeError("an integer cannot be divided by zero");
  return (a < 0 === b < 0 ? 1 : -1) * Math.floor(Math.abs(a) / Math.abs(b)) + 0;
}

/** The remainder of that division; it has the sign of the dividend. */
//@ pure
export function remainder_authorizationPages(a: number, b: number): number {
  //@ requires b !== 0
  return a - b * quotient_authorizationPages(a, b) + 0;
}
