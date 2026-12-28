// GENERATED from spec/connectedAssistants.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: See which assistants can use my account / The page lists live grants only for a signed-in session (spec/connectedAssistants.md) */
export type ConsentsView = "Loading" | "SignInFirstView" | "RetryLaterView" | "NotAllowedView" | "ListView" | "EmptyView" | "ConfirmingRemoval";
/** Story: See which assistants can use my account / The page lists live grants only for a signed-in session (spec/connectedAssistants.md) */
export type LoadReply = "LoadedSignedOut" | "LoadedUnavailable" | "LoadedList";
/** Story: See which assistants can use my account / The page lists live grants only for a signed-in session (spec/connectedAssistants.md) */
export interface ConsentsPage { view: ConsentsView; grants: number; signedIn: boolean; notice: boolean }
/** Story: See which assistants can use my account / The page lists live grants only for a signed-in session (spec/connectedAssistants.md) */
export type BrowserGrantVisibility = "ShowBrowserGrant" | "HideBrowserGrant" | "RetryBrowserGrantList";
/** Story: See which assistants can use my account / A grant card names the assistant as its claim and shows its date and scopes (spec/connectedAssistants.md) */
export type AssistantLabel = "NamedByItself" | "UnnamedAssistant";
/** Story: See which assistants can use my account / A grant card names the assistant as its claim and shows its date and scopes (spec/connectedAssistants.md) */
export interface GrantCard { assistant: AssistantLabel; claimNote: boolean; allowedDate: boolean; scopeList: boolean; removeButton: boolean }
/** Story: See which assistants can use my account / A page without a session offers no sign-in control (spec/connectedAssistants.md) */
export interface ConsentsOffers { removeAccess: boolean; confirmRemove: boolean; keepAccess: boolean; retryLink: boolean }
/** Story: See which assistants can use my account / A page without a session offers no sign-in control (spec/connectedAssistants.md) */
export interface PageChrome { brandMark: boolean; legalLinks: boolean }
/** Story: Remove an assistant's access / A confirmed removal shows its result (spec/connectedAssistants.md) */
export type RemoveReply = "Removed" | "NothingRemoved" | "RemoveSignedOut" | "RemoveUnavailable" | "RemoveRefused" | "RemovedListUnavailable";

/** One variant per transition in the spec. */
export type Event =
  | { type: "load"; loaded: LoadReply; grants: number }
  | { type: "reloadPage" }
  | { type: "chooseRemoval" }
  | { type: "keepAccess" }
  | { type: "confirmRemoval"; removal: RemoveReply; grants: number };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/connectedAssistants.md","transitions":{"load":"Story: See which assistants can use my account / The page lists live grants only for a signed-in session","reloadPage":"Story: See which assistants can use my account / A page without a session offers no sign-in control","chooseRemoval":"Story: Remove an assistant's access / Removal needs a confirmation","keepAccess":"Story: Remove an assistant's access / Removal needs a confirmation","confirmRemoval":"Story: Remove an assistant's access / A confirmed removal shows its result"},"guards":{"load":"Story: See which assistants can use my account / The page lists live grants only for a signed-in session","reloadPage":"Story: See which assistants can use my account / A page without a session offers no sign-in control","chooseRemoval":"Story: Remove an assistant's access / Removal needs a confirmation","keepAccess":"Story: Remove an assistant's access / Removal needs a confirmation","confirmRemoval":"Story: Remove an assistant's access / A confirmed removal shows its result"},"schemas":{"ConsentsView":"Story: See which assistants can use my account / The page lists live grants only for a signed-in session","LoadReply":"Story: See which assistants can use my account / The page lists live grants only for a signed-in session","ConsentsPage":"Story: See which assistants can use my account / The page lists live grants only for a signed-in session","BrowserGrantVisibility":"Story: See which assistants can use my account / The page lists live grants only for a signed-in session","AssistantLabel":"Story: See which assistants can use my account / A grant card names the assistant as its claim and shows its date and scopes","GrantCard":"Story: See which assistants can use my account / A grant card names the assistant as its claim and shows its date and scopes","ConsentsOffers":"Story: See which assistants can use my account / A page without a session offers no sign-in control","PageChrome":"Story: See which assistants can use my account / A page without a session offers no sign-in control","RemoveReply":"Story: Remove an assistant's access / A confirmed removal shows its result"}};

/** Story: See which assistants can use my account / The page lists live grants only for a signed-in session (spec/connectedAssistants.md) */
export const initial: ConsentsPage = { view: "Loading", grants: 0, signedIn: false, notice: false };
/** Story: See which assistants can use my account / A page without a session offers no sign-in control (spec/connectedAssistants.md) */
export const noConsentsOffers: ConsentsOffers = { removeAccess: false, confirmRemove: false, keepAccess: false, retryLink: false };
/** Story: Remove an assistant's access / A confirmed removal shows its result (spec/connectedAssistants.md) */
export const removeConfirmationMs: number = 300000;

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: ConsentsPage): boolean {
  return alwaysGrantsShowOnlyWithSession(current) && alwaysListMatchesGrants(current) && alwaysNoticeOnlyForSignedInRemoval(current);
}

/** Story: See which assistants can use my account / The page lists live grants only for a signed-in session (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function viewForGrants(grants: number): ConsentsView {
  return grants > 0 ? "ListView" : "EmptyView";
}

/** Story: See which assistants can use my account / The page lists live grants only for a signed-in session (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function browserOwnsLiveGrant(sameApp: boolean, samePhone: boolean, samePerson: boolean, active: boolean, asOf: number, grantExpiresAt: number): boolean {
  return sameApp && samePhone && samePerson && active && asOf < grantExpiresAt;
}

/** Story: See which assistants can use my account / The page lists live grants only for a signed-in session (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function lawAnEarlierPhoneOwnerHasNoGrant(sameApp: boolean, samePhone: boolean, active: boolean, asOf: number, grantExpiresAt: number): boolean {
  //@ ensures \result === true
  return !browserOwnsLiveGrant(sameApp, samePhone, false, active, asOf, grantExpiresAt);
}

/** Story: See which assistants can use my account / The page lists live grants only for a signed-in session (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function consentsPageReadsSession(siteIsHub: boolean, sessionForSiteApp: boolean): boolean {
  return siteIsHub || sessionForSiteApp;
}

/** Story: See which assistants can use my account / The page lists live grants only for a signed-in session (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function lawAppSiteReadsOnlyItsOwnSession(sessionForSiteApp: boolean): boolean {
  //@ ensures \result === true
  return consentsPageReadsSession(false, sessionForSiteApp) === sessionForSiteApp;
}

/** Story: See which assistants can use my account / The page lists live grants only for a signed-in session (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function lawHubReadsTheSessionOfEveryApp(sessionForSiteApp: boolean): boolean {
  //@ ensures \result === true
  return consentsPageReadsSession(true, sessionForSiteApp);
}

/** Story: See which assistants can use my account / The page lists live grants only for a signed-in session (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function lawASessionShowsOnlyItsOwnApp(samePhone: boolean, samePerson: boolean, active: boolean, asOf: number, grantExpiresAt: number): boolean {
  //@ ensures \result === true
  return !browserOwnsLiveGrant(false, samePhone, samePerson, active, asOf, grantExpiresAt);
}

/** Story: See which assistants can use my account / The page lists live grants only for a signed-in session (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function browserGrantVisibility(ownedLiveGrant: boolean, authority: string): BrowserGrantVisibility {
  return !ownedLiveGrant || authority === "invalid" ? "HideBrowserGrant" : (authority === "valid" ? "ShowBrowserGrant" : "RetryBrowserGrantList");
}

/** Story: See which assistants can use my account / The page lists live grants only for a signed-in session (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function lawShownGrantHasCurrentAuthority(ownedLiveGrant: boolean, authority: string): boolean {
  //@ ensures \result === true
  return !(browserGrantVisibility(ownedLiveGrant, authority) === "ShowBrowserGrant") || (ownedLiveGrant && authority === "valid");
}

/** Story: See which assistants can use my account / The page lists live grants only for a signed-in session (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function canLoad(page: ConsentsPage, grants: number): boolean {
  return page.view === "Loading" && grants >= 0;
}

/** Story: See which assistants can use my account / The page lists live grants only for a signed-in session (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function load(page: ConsentsPage, loaded: LoadReply, grants: number): ConsentsPage {
  //@ ensures (inv(page) && canLoad(page, grants)) ==> alwaysGrantsShowOnlyWithSession(\result)
  //@ ensures (inv(page) && canLoad(page, grants)) ==> alwaysListMatchesGrants(\result)
  //@ ensures (inv(page) && canLoad(page, grants)) ==> alwaysNoticeOnlyForSignedInRemoval(\result)
  //@ ensures (inv(page) && canLoad(page, grants)) ==> stepKeepAccessChangesNothing(page, "load", \result)
  //@ ensures (inv(page) && canLoad(page, grants)) ==> stepOnlyConfirmedRemovalChangesGrants(page, "load", \result)
  //@ ensures (inv(page) && canLoad(page, grants)) ==> stepNoticeFollowsConfirmedRemoval(page, "load", \result)
  return loaded === "LoadedSignedOut" ? ({ view: "SignInFirstView", grants: 0, signedIn: false, notice: false } as ConsentsPage) : (loaded === "LoadedUnavailable" ? ({ view: "RetryLaterView", grants: 0, signedIn: false, notice: false } as ConsentsPage) : ({ view: viewForGrants(grants), grants: grants, signedIn: true, notice: false } as ConsentsPage));
}

/** Story: See which assistants can use my account / The page lists live grants only for a signed-in session (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function alwaysGrantsShowOnlyWithSession(page: ConsentsPage): boolean {
  return !(page.view === "ListView" || page.view === "EmptyView" || page.view === "ConfirmingRemoval") || page.signedIn;
}

/** Story: See which assistants can use my account / The page lists live grants only for a signed-in session (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function alwaysListMatchesGrants(page: ConsentsPage): boolean {
  return page.grants >= 0 && (!(page.view === "ListView") || page.grants > 0) && (!(page.view === "EmptyView") || page.grants === 0) && (!(page.view === "ConfirmingRemoval") || page.grants > 0);
}

/** Story: See which assistants can use my account / A grant card names the assistant as its claim and shows its date and scopes (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function grantCard(named: boolean): GrantCard {
  return { assistant: named ? "NamedByItself" : "UnnamedAssistant", claimNote: true, allowedDate: true, scopeList: true, removeButton: true };
}

/** Story: See which assistants can use my account / A grant card names the assistant as its claim and shows its date and scopes (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function lawGrantCardShowsClaimDateAndScopes(named: boolean): boolean {
  //@ ensures \result === true
  const local_0: GrantCard = grantCard(named);
  return local_0.claimNote && local_0.allowedDate && local_0.scopeList && local_0.removeButton;
}

/** Story: See which assistants can use my account / A grant card names the assistant as its claim and shows its date and scopes (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function grantCardNamesItsApp(siteIsHub: boolean): boolean {
  return siteIsHub;
}

/** Story: See which assistants can use my account / A grant card names the assistant as its claim and shows its date and scopes (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function lawOnlyTheHubCardNamesTheApp(siteIsHub: boolean): boolean {
  //@ ensures \result === true
  return grantCardNamesItsApp(siteIsHub) === siteIsHub;
}

/** Story: See which assistants can use my account / A page without a session offers no sign-in control (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function offersFor(view: ConsentsView): ConsentsOffers {
  return { removeAccess: view === "ListView", confirmRemove: view === "ConfirmingRemoval", keepAccess: view === "ConfirmingRemoval", retryLink: view === "RetryLaterView" };
}

/** Story: See which assistants can use my account / A page without a session offers no sign-in control (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function chromeFor(view: ConsentsView): PageChrome {
  return { brandMark: view !== "Loading", legalLinks: view !== "Loading" };
}

/** Story: See which assistants can use my account / A page without a session offers no sign-in control (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function lawSignedOutPageOffersNoControl(view: ConsentsView): boolean {
  //@ ensures \result === true
  return !(view === "SignInFirstView" || view === "NotAllowedView") || equal_connectedAssistants(offersFor(view), noConsentsOffers);
}

/** Story: See which assistants can use my account / A page without a session offers no sign-in control (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function lawEveryPageShowsBrandAndLegalLinks(view: ConsentsView): boolean {
  //@ ensures \result === true
  return !(view !== "Loading") || (chromeFor(view).brandMark && chromeFor(view).legalLinks);
}

/** Story: See which assistants can use my account / A page without a session offers no sign-in control (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function canReloadPage(page: ConsentsPage): boolean {
  return offersFor(page.view).retryLink;
}

/** Story: See which assistants can use my account / A page without a session offers no sign-in control (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function reloadPage(page: ConsentsPage): ConsentsPage {
  //@ ensures (inv(page) && canReloadPage(page)) ==> alwaysGrantsShowOnlyWithSession(\result)
  //@ ensures (inv(page) && canReloadPage(page)) ==> alwaysListMatchesGrants(\result)
  //@ ensures (inv(page) && canReloadPage(page)) ==> alwaysNoticeOnlyForSignedInRemoval(\result)
  //@ ensures (inv(page) && canReloadPage(page)) ==> stepKeepAccessChangesNothing(page, "reloadPage", \result)
  //@ ensures (inv(page) && canReloadPage(page)) ==> stepOnlyConfirmedRemovalChangesGrants(page, "reloadPage", \result)
  //@ ensures (inv(page) && canReloadPage(page)) ==> stepNoticeFollowsConfirmedRemoval(page, "reloadPage", \result)
  return { ...page, view: "Loading", grants: 0, signedIn: false, notice: false };
}

/** Story: Remove an assistant's access / Removal needs a confirmation (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function canChooseRemoval(page: ConsentsPage): boolean {
  return page.view === "ListView" && page.grants > 0;
}

/** Story: Remove an assistant's access / Removal needs a confirmation (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function chooseRemoval(page: ConsentsPage): ConsentsPage {
  //@ ensures (inv(page) && canChooseRemoval(page)) ==> alwaysGrantsShowOnlyWithSession(\result)
  //@ ensures (inv(page) && canChooseRemoval(page)) ==> alwaysListMatchesGrants(\result)
  //@ ensures (inv(page) && canChooseRemoval(page)) ==> alwaysNoticeOnlyForSignedInRemoval(\result)
  //@ ensures (inv(page) && canChooseRemoval(page)) ==> stepKeepAccessChangesNothing(page, "chooseRemoval", \result)
  //@ ensures (inv(page) && canChooseRemoval(page)) ==> stepOnlyConfirmedRemovalChangesGrants(page, "chooseRemoval", \result)
  //@ ensures (inv(page) && canChooseRemoval(page)) ==> stepNoticeFollowsConfirmedRemoval(page, "chooseRemoval", \result)
  return { ...page, view: "ConfirmingRemoval", notice: false };
}

/** Story: Remove an assistant's access / Removal needs a confirmation (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function canKeepAccess(page: ConsentsPage): boolean {
  return page.view === "ConfirmingRemoval";
}

/** Story: Remove an assistant's access / Removal needs a confirmation (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function keepAccess(page: ConsentsPage): ConsentsPage {
  //@ ensures (inv(page) && canKeepAccess(page)) ==> alwaysGrantsShowOnlyWithSession(\result)
  //@ ensures (inv(page) && canKeepAccess(page)) ==> alwaysListMatchesGrants(\result)
  //@ ensures (inv(page) && canKeepAccess(page)) ==> alwaysNoticeOnlyForSignedInRemoval(\result)
  //@ ensures (inv(page) && canKeepAccess(page)) ==> stepKeepAccessChangesNothing(page, "keepAccess", \result)
  //@ ensures (inv(page) && canKeepAccess(page)) ==> stepOnlyConfirmedRemovalChangesGrants(page, "keepAccess", \result)
  //@ ensures (inv(page) && canKeepAccess(page)) ==> stepNoticeFollowsConfirmedRemoval(page, "keepAccess", \result)
  return { ...page, view: "ListView" };
}

/** Story: Remove an assistant's access / Removal needs a confirmation (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function stepKeepAccessChangesNothing(before: ConsentsPage, via: string, after: ConsentsPage): boolean {
  return !(via === "keepAccess") || (after.view === "ListView" && after.grants === before.grants && after.signedIn === before.signedIn);
}

/** Story: Remove an assistant's access / Removal needs a confirmation (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function stepOnlyConfirmedRemovalChangesGrants(before: ConsentsPage, via: string, after: ConsentsPage): boolean {
  return !(after.grants !== before.grants) || (via === "load" || via === "reloadPage" || (via === "confirmRemoval" && before.view === "ConfirmingRemoval"));
}

/** Story: Remove an assistant's access / A confirmed removal shows its result (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function removalConfirmationEndsAt(issuedAt: number, grantExpiresAt: number): number {
  return exact_connectedAssistants(issuedAt + removeConfirmationMs) < grantExpiresAt ? exact_connectedAssistants(issuedAt + removeConfirmationMs) : grantExpiresAt;
}

/** Story: Remove an assistant's access / A confirmed removal shows its result (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function lawConfirmationLastsAtMostFiveMinutes(ownedLiveGrant: boolean, issuedAt: number, grantExpiresAt: number, asOf: number): boolean {
  //@ ensures \result === true
  return !removalFormMayRevoke(ownedLiveGrant, true, asOf, removalConfirmationEndsAt(issuedAt, grantExpiresAt)) || (asOf < exact_connectedAssistants(issuedAt + removeConfirmationMs) && asOf < grantExpiresAt);
}

/** Story: Remove an assistant's access / A confirmed removal shows its result (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function browserRemovalProofMatches(currentVerified: boolean, exactBinding: boolean, exactDirectPredecessor: boolean): boolean {
  return currentVerified && (exactBinding || exactDirectPredecessor);
}

/** Story: Remove an assistant's access / A confirmed removal shows its result (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function lawRemovalProofRequiresCurrentSession(exactBinding: boolean, exactDirectPredecessor: boolean): boolean {
  //@ ensures \result === true
  return !browserRemovalProofMatches(false, exactBinding, exactDirectPredecessor);
}

/** Story: Remove an assistant's access / A confirmed removal shows its result (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function lawAnotherBrowserSessionCannotConfirm(currentVerified: boolean): boolean {
  //@ ensures \result === true
  return !browserRemovalProofMatches(currentVerified, false, false);
}

/** Story: Remove an assistant's access / A confirmed removal shows its result (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function removalFormMayRevoke(ownedLiveGrant: boolean, exactBrowserConfirmation: boolean, asOf: number, confirmationEndsAt: number): boolean {
  return ownedLiveGrant && exactBrowserConfirmation && asOf < confirmationEndsAt;
}

/** Story: Remove an assistant's access / A confirmed removal shows its result (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function lawCannotRevokeWithoutConfirmation(ownedLiveGrant: boolean, asOf: number, confirmationEndsAt: number): boolean {
  //@ ensures \result === true
  return !removalFormMayRevoke(ownedLiveGrant, false, asOf, confirmationEndsAt);
}

/** Story: Remove an assistant's access / A confirmed removal shows its result (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function removalListRetry(removal: string): RemoveReply {
  return removal === "Removed" ? "RemovedListUnavailable" : "RemoveUnavailable";
}

/** Story: Remove an assistant's access / A confirmed removal shows its result (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function canConfirmRemoval(page: ConsentsPage, grants: number): boolean {
  return page.view === "ConfirmingRemoval" && grants >= 0;
}

/** Story: Remove an assistant's access / A confirmed removal shows its result (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function confirmRemoval(page: ConsentsPage, removal: RemoveReply, grants: number): ConsentsPage {
  //@ ensures (inv(page) && canConfirmRemoval(page, grants)) ==> alwaysGrantsShowOnlyWithSession(\result)
  //@ ensures (inv(page) && canConfirmRemoval(page, grants)) ==> alwaysListMatchesGrants(\result)
  //@ ensures (inv(page) && canConfirmRemoval(page, grants)) ==> alwaysNoticeOnlyForSignedInRemoval(\result)
  //@ ensures (inv(page) && canConfirmRemoval(page, grants)) ==> stepKeepAccessChangesNothing(page, "confirmRemoval", \result)
  //@ ensures (inv(page) && canConfirmRemoval(page, grants)) ==> stepOnlyConfirmedRemovalChangesGrants(page, "confirmRemoval", \result)
  //@ ensures (inv(page) && canConfirmRemoval(page, grants)) ==> stepNoticeFollowsConfirmedRemoval(page, "confirmRemoval", \result)
  return removal === "RemoveSignedOut" ? ({ view: "SignInFirstView", grants: 0, signedIn: false, notice: false } as ConsentsPage) : (removal === "RemoveUnavailable" ? ({ view: "RetryLaterView", grants: 0, signedIn: false, notice: false } as ConsentsPage) : (removal === "RemovedListUnavailable" ? ({ view: "RetryLaterView", grants: 0, signedIn: true, notice: true } as ConsentsPage) : (removal === "RemoveRefused" ? ({ view: "NotAllowedView", grants: 0, signedIn: false, notice: false } as ConsentsPage) : ({ view: viewForGrants(grants), grants: grants, signedIn: true, notice: removal === "Removed" } as ConsentsPage))));
}

/** Story: Remove an assistant's access / A confirmed removal shows its result (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function alwaysNoticeOnlyForSignedInRemoval(page: ConsentsPage): boolean {
  return !page.notice || (page.signedIn && (page.view === "ListView" || page.view === "EmptyView" || page.view === "RetryLaterView"));
}

/** Story: Remove an assistant's access / A confirmed removal shows its result (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function stepNoticeFollowsConfirmedRemoval(before: ConsentsPage, via: string, after: ConsentsPage): boolean {
  return !(after.notice && !before.notice) || (via === "confirmRemoval" && before.view === "ConfirmingRemoval");
}

/** Story: Remove an assistant's access / Each page and each outcome can occur (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function sometimesSignInFirst(page: ConsentsPage): boolean {
  return page.view === "SignInFirstView";
}

/** Story: Remove an assistant's access / Each page and each outcome can occur (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function sometimesRetryLater(page: ConsentsPage): boolean {
  return page.view === "RetryLaterView";
}

/** Story: Remove an assistant's access / Each page and each outcome can occur (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function sometimesNotAllowed(page: ConsentsPage): boolean {
  return page.view === "NotAllowedView";
}

/** Story: Remove an assistant's access / Each page and each outcome can occur (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function sometimesEmpty(page: ConsentsPage): boolean {
  return page.view === "EmptyView" && !page.notice;
}

/** Story: Remove an assistant's access / Each page and each outcome can occur (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function sometimesListed(page: ConsentsPage): boolean {
  return page.view === "ListView";
}

/** Story: Remove an assistant's access / Each page and each outcome can occur (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function sometimesConfirming(page: ConsentsPage): boolean {
  return page.view === "ConfirmingRemoval";
}

/** Story: Remove an assistant's access / Each page and each outcome can occur (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function sometimesAccessRemoved(page: ConsentsPage): boolean {
  return page.view === "ListView" && page.notice;
}

/** Story: Remove an assistant's access / Each page and each outcome can occur (spec/connectedAssistants.md) @throws {never} */
//@ pure
export function sometimesLastAccessRemoved(page: ConsentsPage): boolean {
  return page.view === "EmptyView" && page.notice;
}

function adapter_field_connectedAssistants(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: ConsentsPage, event: Event): boolean {
  if (event.type === "load") return canLoad(current, event.grants);
  if (event.type === "reloadPage") return canReloadPage(current);
  if (event.type === "chooseRemoval") return canChooseRemoval(current);
  if (event.type === "keepAccess") return canKeepAccess(current);
  if (event.type === "confirmRemoval") return canConfirmRemoval(current, event.grants);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: ConsentsPage, event: Event): ConsentsPage {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "load") return canLoad(current, event.grants) ? load(current, event.loaded, event.grants) : current;
  if (event.type === "reloadPage") return canReloadPage(current) ? reloadPage(current) : current;
  if (event.type === "chooseRemoval") return canChooseRemoval(current) ? chooseRemoval(current) : current;
  if (event.type === "keepAccess") return canKeepAccess(current) ? keepAccess(current) : current;
  if (event.type === "confirmRemoval") return canConfirmRemoval(current, event.grants) ? confirmRemoval(current, event.removal, event.grants) : current;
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
    if (type === "load") { const r0 = Object.hasOwn(raw, "loaded") ? raw["loaded"] : undefined; const p0 = (r0 === "LoadedSignedOut" || r0 === "LoadedUnavailable" || r0 === "LoadedList") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "grants") ? raw["grants"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; return { type: "load", loaded: p0, grants: p1 }; }
    if (type === "reloadPage") return { type: "reloadPage" };
    if (type === "chooseRemoval") return { type: "chooseRemoval" };
    if (type === "keepAccess") return { type: "keepAccess" };
    if (type === "confirmRemoval") { const r0 = Object.hasOwn(raw, "removal") ? raw["removal"] : undefined; const p0 = (r0 === "Removed" || r0 === "NothingRemoved" || r0 === "RemoveSignedOut" || r0 === "RemoveUnavailable" || r0 === "RemoveRefused" || r0 === "RemovedListUnavailable") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "grants") ? raw["grants"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; return { type: "confirmRemoval", removal: p0, grants: p1 }; }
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
export function parseState(x: unknown): ConsentsPage | undefined {
  try {
    const parse_ConsentsPage = (v: unknown): ConsentsPage | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 4) return undefined; const f0_r0 = adapter_field_connectedAssistants(o0, "view"); const f0_v0 = (f0_r0 === "Loading" || f0_r0 === "SignInFirstView" || f0_r0 === "RetryLaterView" || f0_r0 === "NotAllowedView" || f0_r0 === "ListView" || f0_r0 === "EmptyView" || f0_r0 === "ConfirmingRemoval") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_connectedAssistants(o0, "grants"); const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_connectedAssistants(o0, "signedIn"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_connectedAssistants(o0, "notice"); const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; return { view: f0_v0, grants: f0_v1, signedIn: f0_v2, notice: f0_v3 }; };
    const parsed: ConsentsPage | undefined = parse_ConsentsPage(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): ConsentsPage {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_connectedAssistants(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}

/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set). @throws {never} */
export function equal_connectedAssistants(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equal_connectedAssistants(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => Object.hasOwn(b, k) && equal_connectedAssistants((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
