// GENERATED from spec/photoRelayReview.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer (spec/photoRelayReview.md) */
export type SelectionPhase = "Selecting" | "CheckingParties" | "CheckingPhoto" | "ResolvingNotice" | "ReadyToStore" | "StoredSelection" | "SelectionRefused";
/** Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer (spec/photoRelayReview.md) */
export type ReviewState = "ScreeningReview" | "PendingReview" | "ApprovedReview" | "RejectedReview" | "RevokedReview" | "ExpiredReview";
/** Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer (spec/photoRelayReview.md) */
export interface PhotoSelection { phase: SelectionPhase; review: ReviewState }
/** Story: Let an automatic check clear each photo of my offer / An automatic check screens each photo, and only a photo it does not clear goes to staff (spec/photoRelayReview.md) */
export type ScreenVerdict = "ScreenClean" | "ScreenFlagged" | "ScreenUnusable" | "ScreenCannotRun";
/** Story: Let an automatic check clear each photo of my offer / An automatic check screens each photo, and only a photo it does not clear goes to staff (spec/photoRelayReview.md) */
export type ScreenOutcome = "ReleasePhoto" | "HoldForStaff" | "RetryScreen";
/** Story: Let an automatic check clear each photo of my offer / A safety staff member can approve a current pending item (spec/photoRelayReview.md) */
export type ReviewChoice = "ApprovePhoto" | "RejectPhoto" | "KeepPending";
/** Story: Let an automatic check clear each photo of my offer / A safety staff member can approve a current pending item (spec/photoRelayReview.md) */
export type ReviewNeedsCurrentReviewChoice = Extract<ReviewChoice, "ApprovePhoto">;

/** One variant per transition in the spec. */
export type Event =
  | { type: "checkSelection"; inputValid: boolean; explicitConsent: boolean }
  | { type: "checkParties"; senderMatches: boolean; differentPeople: boolean; differentMembers: boolean }
  | { type: "checkPhoto"; currentPhoto: boolean }
  | { type: "resolveNotice"; readyNotice: boolean }
  | { type: "recordSelection" }
  | { type: "screenSelection"; screenOutcome: ScreenOutcome; now: number; deadline: number }
  | { type: "recordReview"; choice: ReviewChoice; reviewerAuthorized: boolean; currentItem: boolean; itemLive: boolean }
  | { type: "revokeSelection"; ownerMatches: boolean }
  | { type: "expireSelection"; now: number; deadline: number };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/photoRelayReview.md","transitions":{"checkSelection":"Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer","checkParties":"Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer","checkPhoto":"Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer","resolveNotice":"Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer","recordSelection":"Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer","screenSelection":"Story: Let an automatic check clear each photo of my offer / An automatic check screens each photo, and only a photo it does not clear goes to staff","recordReview":"Story: Let an automatic check clear each photo of my offer / A safety staff member can approve a current pending item","revokeSelection":"Story: Let an automatic check clear each photo of my offer / Held visibility is separate from delivery and owner cancellation","expireSelection":"Story: Let an automatic check clear each photo of my offer / A photo that is not cleared by its deadline expires, and its offer settles"},"guards":{"checkSelection":"Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer","checkParties":"Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer","checkPhoto":"Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer","resolveNotice":"Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer","recordSelection":"Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer","screenSelection":"Story: Let an automatic check clear each photo of my offer / An automatic check screens each photo, and only a photo it does not clear goes to staff","recordReview":"Story: Let an automatic check clear each photo of my offer / A safety staff member can approve a current pending item","revokeSelection":"Story: Let an automatic check clear each photo of my offer / Held visibility is separate from delivery and owner cancellation","expireSelection":"Story: Let an automatic check clear each photo of my offer / A photo that is not cleared by its deadline expires, and its offer settles"},"schemas":{"SelectionPhase":"Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer","ReviewState":"Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer","PhotoSelection":"Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer","ScreenVerdict":"Story: Let an automatic check clear each photo of my offer / An automatic check screens each photo, and only a photo it does not clear goes to staff","ScreenOutcome":"Story: Let an automatic check clear each photo of my offer / An automatic check screens each photo, and only a photo it does not clear goes to staff","ReviewChoice":"Story: Let an automatic check clear each photo of my offer / A safety staff member can approve a current pending item","ReviewNeedsCurrentReviewChoice":"Story: Let an automatic check clear each photo of my offer / A safety staff member can approve a current pending item"}};

/** Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer (spec/photoRelayReview.md) */
export const relayItemTtlMs: number = 43200000;
/** Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer (spec/photoRelayReview.md) */
export const initial: PhotoSelection = { phase: "Selecting", review: "ScreeningReview" };
/** Story: Let an automatic check clear each photo of my offer / An automatic check screens each photo, and only a photo it does not clear goes to staff (spec/photoRelayReview.md) */
export const photoScreenCleanBelow: number = 100;
/** Story: Let an automatic check clear each photo of my offer / An automatic check screens each photo, and only a photo it does not clear goes to staff (spec/photoRelayReview.md) */
export const photoScreenRetryMax: number = 5;

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: PhotoSelection): boolean {
  return alwaysSelectionStartsScreening(current);
}

/** Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function canCheckSelection(s: PhotoSelection): boolean {
  return s.phase === "Selecting";
}

/** Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function checkSelection(s: PhotoSelection, inputValid: boolean, explicitConsent: boolean): PhotoSelection {
  //@ ensures (inv(s) && canCheckSelection(s)) ==> alwaysSelectionStartsScreening(\result)
  //@ ensures (inv(s) && canCheckSelection(s)) ==> stepOnlyTheScreenLeavesTheCheck(s, "checkSelection", \result)
  //@ ensures (inv(s) && canCheckSelection(s)) ==> stepOnlyReviewApproves(s, "checkSelection", \result)
  //@ ensures (inv(s) && canCheckSelection(s)) ==> stepRevocationIsFinal(s, \result)
  //@ ensures (inv(s) && canCheckSelection(s)) ==> stepOnlyDeadlineExpires(s, "checkSelection", \result)
  //@ ensures (inv(s) && canCheckSelection(s)) ==> stepExpiredStaysUndelivered(s, \result)
  return { ...s, phase: inputValid && explicitConsent ? "CheckingParties" : "SelectionRefused" };
}

/** Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function canCheckParties(s: PhotoSelection): boolean {
  return s.phase === "CheckingParties";
}

/** Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function checkParties(s: PhotoSelection, senderMatches: boolean, differentPeople: boolean, differentMembers: boolean): PhotoSelection {
  //@ ensures (inv(s) && canCheckParties(s)) ==> alwaysSelectionStartsScreening(\result)
  //@ ensures (inv(s) && canCheckParties(s)) ==> stepOnlyTheScreenLeavesTheCheck(s, "checkParties", \result)
  //@ ensures (inv(s) && canCheckParties(s)) ==> stepOnlyReviewApproves(s, "checkParties", \result)
  //@ ensures (inv(s) && canCheckParties(s)) ==> stepRevocationIsFinal(s, \result)
  //@ ensures (inv(s) && canCheckParties(s)) ==> stepOnlyDeadlineExpires(s, "checkParties", \result)
  //@ ensures (inv(s) && canCheckParties(s)) ==> stepExpiredStaysUndelivered(s, \result)
  return { ...s, phase: senderMatches && differentPeople && differentMembers ? "CheckingPhoto" : "SelectionRefused" };
}

/** Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function canCheckPhoto(s: PhotoSelection): boolean {
  return s.phase === "CheckingPhoto";
}

/** Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function checkPhoto(s: PhotoSelection, currentPhoto: boolean): PhotoSelection {
  //@ ensures (inv(s) && canCheckPhoto(s)) ==> alwaysSelectionStartsScreening(\result)
  //@ ensures (inv(s) && canCheckPhoto(s)) ==> stepOnlyTheScreenLeavesTheCheck(s, "checkPhoto", \result)
  //@ ensures (inv(s) && canCheckPhoto(s)) ==> stepOnlyReviewApproves(s, "checkPhoto", \result)
  //@ ensures (inv(s) && canCheckPhoto(s)) ==> stepRevocationIsFinal(s, \result)
  //@ ensures (inv(s) && canCheckPhoto(s)) ==> stepOnlyDeadlineExpires(s, "checkPhoto", \result)
  //@ ensures (inv(s) && canCheckPhoto(s)) ==> stepExpiredStaysUndelivered(s, \result)
  return { ...s, phase: currentPhoto ? "ResolvingNotice" : "SelectionRefused" };
}

/** Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function canResolveNotice(s: PhotoSelection): boolean {
  return s.phase === "ResolvingNotice";
}

/** Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function resolveNotice(s: PhotoSelection, readyNotice: boolean): PhotoSelection {
  //@ ensures (inv(s) && canResolveNotice(s)) ==> alwaysSelectionStartsScreening(\result)
  //@ ensures (inv(s) && canResolveNotice(s)) ==> stepOnlyTheScreenLeavesTheCheck(s, "resolveNotice", \result)
  //@ ensures (inv(s) && canResolveNotice(s)) ==> stepOnlyReviewApproves(s, "resolveNotice", \result)
  //@ ensures (inv(s) && canResolveNotice(s)) ==> stepRevocationIsFinal(s, \result)
  //@ ensures (inv(s) && canResolveNotice(s)) ==> stepOnlyDeadlineExpires(s, "resolveNotice", \result)
  //@ ensures (inv(s) && canResolveNotice(s)) ==> stepExpiredStaysUndelivered(s, \result)
  return { ...s, phase: readyNotice ? "ReadyToStore" : "SelectionRefused" };
}

/** Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function canRecordSelection(s: PhotoSelection): boolean {
  return s.phase === "ReadyToStore";
}

/** Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function recordSelection(s: PhotoSelection): PhotoSelection {
  //@ ensures (inv(s) && canRecordSelection(s)) ==> alwaysSelectionStartsScreening(\result)
  //@ ensures (inv(s) && canRecordSelection(s)) ==> stepOnlyTheScreenLeavesTheCheck(s, "recordSelection", \result)
  //@ ensures (inv(s) && canRecordSelection(s)) ==> stepOnlyReviewApproves(s, "recordSelection", \result)
  //@ ensures (inv(s) && canRecordSelection(s)) ==> stepRevocationIsFinal(s, \result)
  //@ ensures (inv(s) && canRecordSelection(s)) ==> stepOnlyDeadlineExpires(s, "recordSelection", \result)
  //@ ensures (inv(s) && canRecordSelection(s)) ==> stepExpiredStaysUndelivered(s, \result)
  return { ...s, phase: "StoredSelection" };
}

/** Story: Let an automatic check clear each photo of my offer / Store one item for each photo of an accepted offer (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function alwaysSelectionStartsScreening(s: PhotoSelection): boolean {
  return !(s.phase !== "StoredSelection") || s.review === "ScreeningReview";
}

/** Story: Let an automatic check clear each photo of my offer / An automatic check screens each photo, and only a photo it does not clear goes to staff (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function photoScreenVerdictFor(usable: boolean, answered: boolean, riskPerMille: number): ScreenVerdict {
  return !usable ? "ScreenUnusable" : (!answered || riskPerMille < 0 || riskPerMille > 1000 ? "ScreenCannotRun" : (riskPerMille < photoScreenCleanBelow ? "ScreenClean" : "ScreenFlagged"));
}

/** Story: Let an automatic check clear each photo of my offer / An automatic check screens each photo, and only a photo it does not clear goes to staff (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function photoScreenOutcomeFor(verdict: ScreenVerdict, attempts: number): ScreenOutcome {
  return verdict === "ScreenClean" ? "ReleasePhoto" : (verdict === "ScreenFlagged" || verdict === "ScreenUnusable" ? "HoldForStaff" : (exact_photoRelayReview(attempts + 1) >= photoScreenRetryMax ? "HoldForStaff" : "RetryScreen"));
}

/** Story: Let an automatic check clear each photo of my offer / An automatic check screens each photo, and only a photo it does not clear goes to staff (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function photoScreenRetryDelayMs(attempts: number): number {
  return attempts <= 0 ? 60000 : (attempts === 1 ? 300000 : (attempts === 2 ? 900000 : 3600000));
}

/** Story: Let an automatic check clear each photo of my offer / An automatic check screens each photo, and only a photo it does not clear goes to staff (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function canScreenSelection(s: PhotoSelection, now: number, deadline: number): boolean {
  return s.phase === "StoredSelection" && s.review === "ScreeningReview" && now < deadline;
}

/** Story: Let an automatic check clear each photo of my offer / An automatic check screens each photo, and only a photo it does not clear goes to staff (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function screenSelection(s: PhotoSelection, screenOutcome: ScreenOutcome, now: number, deadline: number): PhotoSelection {
  //@ ensures (inv(s) && canScreenSelection(s, now, deadline)) ==> alwaysSelectionStartsScreening(\result)
  //@ ensures (inv(s) && canScreenSelection(s, now, deadline)) ==> stepOnlyTheScreenLeavesTheCheck(s, "screenSelection", \result)
  //@ ensures (inv(s) && canScreenSelection(s, now, deadline)) ==> stepOnlyReviewApproves(s, "screenSelection", \result)
  //@ ensures (inv(s) && canScreenSelection(s, now, deadline)) ==> stepRevocationIsFinal(s, \result)
  //@ ensures (inv(s) && canScreenSelection(s, now, deadline)) ==> stepOnlyDeadlineExpires(s, "screenSelection", \result)
  //@ ensures (inv(s) && canScreenSelection(s, now, deadline)) ==> stepExpiredStaysUndelivered(s, \result)
  return { ...s, review: screenOutcome === "ReleasePhoto" ? "ApprovedReview" : (screenOutcome === "HoldForStaff" ? "PendingReview" : "ScreeningReview") };
}

/** Story: Let an automatic check clear each photo of my offer / An automatic check screens each photo, and only a photo it does not clear goes to staff (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function lawOnlyACleanScreenReleases(verdict: ScreenVerdict, attempts: number): boolean {
  //@ ensures \result === true
  return !(photoScreenOutcomeFor(verdict, attempts) === "ReleasePhoto") || verdict === "ScreenClean";
}

/** Story: Let an automatic check clear each photo of my offer / An automatic check screens each photo, and only a photo it does not clear goes to staff (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function lawAScreenThatCannotRunNeverReleases(attempts: number): boolean {
  //@ ensures \result === true
  return photoScreenOutcomeFor("ScreenCannotRun", attempts) !== "ReleasePhoto";
}

/** Story: Let an automatic check clear each photo of my offer / An automatic check screens each photo, and only a photo it does not clear goes to staff (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function lawFlaggedPhotosGoToStaff(attempts: number): boolean {
  //@ ensures \result === true
  return photoScreenOutcomeFor("ScreenFlagged", attempts) === "HoldForStaff" && photoScreenOutcomeFor("ScreenUnusable", attempts) === "HoldForStaff";
}

/** Story: Let an automatic check clear each photo of my offer / An automatic check screens each photo, and only a photo it does not clear goes to staff (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function lawRetriesEndAtStaff(attempts: number): boolean {
  //@ ensures \result === true
  return !(exact_photoRelayReview(attempts + 1) >= photoScreenRetryMax) || photoScreenOutcomeFor("ScreenCannotRun", attempts) === "HoldForStaff";
}

/** Story: Let an automatic check clear each photo of my offer / An automatic check screens each photo, and only a photo it does not clear goes to staff (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function lawCleanNeedsAnAnswer(usable: boolean, riskPerMille: number): boolean {
  //@ ensures \result === true
  return photoScreenVerdictFor(usable, false, riskPerMille) !== "ScreenClean";
}

/** Story: Let an automatic check clear each photo of my offer / An automatic check screens each photo, and only a photo it does not clear goes to staff (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function lawRetryWaits(attempts: number): boolean {
  //@ ensures \result === true
  return photoScreenRetryDelayMs(attempts) > 0;
}

/** Story: Let an automatic check clear each photo of my offer / An automatic check screens each photo, and only a photo it does not clear goes to staff (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function stepOnlyTheScreenLeavesTheCheck(before: PhotoSelection, via: string, after: PhotoSelection): boolean {
  return !(before.review === "ScreeningReview" && after.review !== "ScreeningReview") || (via === "screenSelection" || via === "revokeSelection" || via === "expireSelection");
}

/** Story: Let an automatic check clear each photo of my offer / An automatic check screens each photo, and only a photo it does not clear goes to staff (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function sometimesScreening(s: PhotoSelection): boolean {
  return s.phase === "StoredSelection" && s.review === "ScreeningReview";
}

/** Story: Let an automatic check clear each photo of my offer / An automatic check screens each photo, and only a photo it does not clear goes to staff (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function sometimesHeldForStaff(s: PhotoSelection): boolean {
  return s.phase === "StoredSelection" && s.review === "PendingReview";
}

/** Story: Let an automatic check clear each photo of my offer / A safety staff member can approve a current pending item (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function photoReviewable(s: PhotoSelection): boolean {
  return s.phase === "StoredSelection" && (s.review === "PendingReview" || s.review === "ApprovedReview");
}

/** Story: Let an automatic check clear each photo of my offer / A safety staff member can approve a current pending item (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function reviewNeedsCurrent(choice: ReviewChoice): boolean {
  return choice === "ApprovePhoto";
}

/** Story: Let an automatic check clear each photo of my offer / A safety staff member can approve a current pending item (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function photoReviewMayProceed(s: PhotoSelection, choice: ReviewChoice, reviewerAuthorized: boolean, itemLive: boolean): boolean {
  return photoReviewable(s) && reviewerAuthorized && itemLive && (choice === "RejectPhoto" || (choice === "ApprovePhoto" && s.review === "PendingReview"));
}

/** Story: Let an automatic check clear each photo of my offer / A safety staff member can approve a current pending item (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function canRecordReview(s: PhotoSelection, choice: ReviewChoice, reviewerAuthorized: boolean, currentItem: boolean, itemLive: boolean): boolean {
  return photoReviewMayProceed(s, choice, reviewerAuthorized, itemLive) && (!reviewNeedsCurrent(choice) || currentItem);
}

/** Story: Let an automatic check clear each photo of my offer / A safety staff member can approve a current pending item (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function recordReview(s: PhotoSelection, choice: ReviewChoice, reviewerAuthorized: boolean, currentItem: boolean, itemLive: boolean): PhotoSelection {
  //@ ensures (inv(s) && canRecordReview(s, choice, reviewerAuthorized, currentItem, itemLive)) ==> alwaysSelectionStartsScreening(\result)
  //@ ensures (inv(s) && canRecordReview(s, choice, reviewerAuthorized, currentItem, itemLive)) ==> stepOnlyTheScreenLeavesTheCheck(s, "recordReview", \result)
  //@ ensures (inv(s) && canRecordReview(s, choice, reviewerAuthorized, currentItem, itemLive)) ==> stepOnlyReviewApproves(s, "recordReview", \result)
  //@ ensures (inv(s) && canRecordReview(s, choice, reviewerAuthorized, currentItem, itemLive)) ==> stepRevocationIsFinal(s, \result)
  //@ ensures (inv(s) && canRecordReview(s, choice, reviewerAuthorized, currentItem, itemLive)) ==> stepOnlyDeadlineExpires(s, "recordReview", \result)
  //@ ensures (inv(s) && canRecordReview(s, choice, reviewerAuthorized, currentItem, itemLive)) ==> stepExpiredStaysUndelivered(s, \result)
  return { ...s, review: choice === "ApprovePhoto" ? "ApprovedReview" : (s.review === "ApprovedReview" ? "RevokedReview" : "RejectedReview") };
}

/** Story: Let an automatic check clear each photo of my offer / A safety staff member can approve a current pending item (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function stepOnlyReviewApproves(before: PhotoSelection, via: string, after: PhotoSelection): boolean {
  return !(before.review !== "ApprovedReview" && after.review === "ApprovedReview") || (via === "recordReview" || via === "screenSelection");
}

/** Story: Let an automatic check clear each photo of my offer / Held visibility is separate from delivery and owner cancellation (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function photoHeldForReview(s: PhotoSelection): boolean {
  return s.phase === "StoredSelection" && s.review === "PendingReview";
}

/** Story: Let an automatic check clear each photo of my offer / Held visibility is separate from delivery and owner cancellation (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function reviewPreviewAllowed(s: PhotoSelection, reviewerAuthorized: boolean, itemLive: boolean): boolean {
  return photoHeldForReview(s) && reviewerAuthorized && itemLive;
}

/** Story: Let an automatic check clear each photo of my offer / Held visibility is separate from delivery and owner cancellation (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function reviewAuthorizationCurrent(s: PhotoSelection, configured: boolean, reviewerAuthorized: boolean, itemLive: boolean, samePolicy: boolean): boolean {
  return photoReviewable(s) && configured && reviewerAuthorized && itemLive && samePolicy;
}

/** Story: Let an automatic check clear each photo of my offer / Held visibility is separate from delivery and owner cancellation (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function canRevokeSelection(s: PhotoSelection, ownerMatches: boolean): boolean {
  return s.phase === "StoredSelection" && ownerMatches;
}

/** Story: Let an automatic check clear each photo of my offer / Held visibility is separate from delivery and owner cancellation (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function revokeSelection(s: PhotoSelection, ownerMatches: boolean): PhotoSelection {
  //@ ensures (inv(s) && canRevokeSelection(s, ownerMatches)) ==> alwaysSelectionStartsScreening(\result)
  //@ ensures (inv(s) && canRevokeSelection(s, ownerMatches)) ==> stepOnlyTheScreenLeavesTheCheck(s, "revokeSelection", \result)
  //@ ensures (inv(s) && canRevokeSelection(s, ownerMatches)) ==> stepOnlyReviewApproves(s, "revokeSelection", \result)
  //@ ensures (inv(s) && canRevokeSelection(s, ownerMatches)) ==> stepRevocationIsFinal(s, \result)
  //@ ensures (inv(s) && canRevokeSelection(s, ownerMatches)) ==> stepOnlyDeadlineExpires(s, "revokeSelection", \result)
  //@ ensures (inv(s) && canRevokeSelection(s, ownerMatches)) ==> stepExpiredStaysUndelivered(s, \result)
  return { ...s, review: "RevokedReview" };
}

/** Story: Let an automatic check clear each photo of my offer / Held visibility is separate from delivery and owner cancellation (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function stepRevocationIsFinal(before: PhotoSelection, after: PhotoSelection): boolean {
  return !(before.review === "RevokedReview") || after.review === "RevokedReview";
}

/** Story: Let an automatic check clear each photo of my offer / Held visibility is separate from delivery and owner cancellation (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function sometimesApproved(s: PhotoSelection): boolean {
  return s.review === "ApprovedReview";
}

/** Story: Let an automatic check clear each photo of my offer / Held visibility is separate from delivery and owner cancellation (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function sometimesRevoked(s: PhotoSelection): boolean {
  return s.review === "RevokedReview";
}

/** Story: Let an automatic check clear each photo of my offer / A photo that is not cleared by its deadline expires, and its offer settles (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function canExpireSelection(s: PhotoSelection, now: number, deadline: number): boolean {
  return s.phase === "StoredSelection" && (s.review === "PendingReview" || s.review === "ScreeningReview") && now >= deadline;
}

/** Story: Let an automatic check clear each photo of my offer / A photo that is not cleared by its deadline expires, and its offer settles (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function expireSelection(s: PhotoSelection, now: number, deadline: number): PhotoSelection {
  //@ ensures (inv(s) && canExpireSelection(s, now, deadline)) ==> alwaysSelectionStartsScreening(\result)
  //@ ensures (inv(s) && canExpireSelection(s, now, deadline)) ==> stepOnlyTheScreenLeavesTheCheck(s, "expireSelection", \result)
  //@ ensures (inv(s) && canExpireSelection(s, now, deadline)) ==> stepOnlyReviewApproves(s, "expireSelection", \result)
  //@ ensures (inv(s) && canExpireSelection(s, now, deadline)) ==> stepRevocationIsFinal(s, \result)
  //@ ensures (inv(s) && canExpireSelection(s, now, deadline)) ==> stepOnlyDeadlineExpires(s, "expireSelection", \result)
  //@ ensures (inv(s) && canExpireSelection(s, now, deadline)) ==> stepExpiredStaysUndelivered(s, \result)
  return { ...s, review: "ExpiredReview" };
}

/** Story: Let an automatic check clear each photo of my offer / A photo that is not cleared by its deadline expires, and its offer settles (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function stepOnlyDeadlineExpires(before: PhotoSelection, via: string, after: PhotoSelection): boolean {
  return !(before.review !== "ExpiredReview" && after.review === "ExpiredReview") || via === "expireSelection";
}

/** Story: Let an automatic check clear each photo of my offer / A photo that is not cleared by its deadline expires, and its offer settles (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function stepExpiredStaysUndelivered(before: PhotoSelection, after: PhotoSelection): boolean {
  return !(before.review === "ExpiredReview") || (after.review === "ExpiredReview" || after.review === "RevokedReview");
}

/** Story: Let an automatic check clear each photo of my offer / A photo that is not cleared by its deadline expires, and its offer settles (spec/photoRelayReview.md) @throws {never} */
//@ pure
export function sometimesExpired(s: PhotoSelection): boolean {
  return s.review === "ExpiredReview";
}

function adapter_field_photoRelayReview(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: PhotoSelection, event: Event): boolean {
  if (event.type === "checkSelection") return canCheckSelection(current);
  if (event.type === "checkParties") return canCheckParties(current);
  if (event.type === "checkPhoto") return canCheckPhoto(current);
  if (event.type === "resolveNotice") return canResolveNotice(current);
  if (event.type === "recordSelection") return canRecordSelection(current);
  if (event.type === "screenSelection") return canScreenSelection(current, event.now, event.deadline);
  if (event.type === "recordReview") return canRecordReview(current, event.choice, event.reviewerAuthorized, event.currentItem, event.itemLive);
  if (event.type === "revokeSelection") return canRevokeSelection(current, event.ownerMatches);
  if (event.type === "expireSelection") return canExpireSelection(current, event.now, event.deadline);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: PhotoSelection, event: Event): PhotoSelection {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "checkSelection") return canCheckSelection(current) ? checkSelection(current, event.inputValid, event.explicitConsent) : current;
  if (event.type === "checkParties") return canCheckParties(current) ? checkParties(current, event.senderMatches, event.differentPeople, event.differentMembers) : current;
  if (event.type === "checkPhoto") return canCheckPhoto(current) ? checkPhoto(current, event.currentPhoto) : current;
  if (event.type === "resolveNotice") return canResolveNotice(current) ? resolveNotice(current, event.readyNotice) : current;
  if (event.type === "recordSelection") return canRecordSelection(current) ? recordSelection(current) : current;
  if (event.type === "screenSelection") return canScreenSelection(current, event.now, event.deadline) ? screenSelection(current, event.screenOutcome, event.now, event.deadline) : current;
  if (event.type === "recordReview") return canRecordReview(current, event.choice, event.reviewerAuthorized, event.currentItem, event.itemLive) ? recordReview(current, event.choice, event.reviewerAuthorized, event.currentItem, event.itemLive) : current;
  if (event.type === "revokeSelection") return canRevokeSelection(current, event.ownerMatches) ? revokeSelection(current, event.ownerMatches) : current;
  if (event.type === "expireSelection") return canExpireSelection(current, event.now, event.deadline) ? expireSelection(current, event.now, event.deadline) : current;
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
    if (type === "checkSelection") { const r0 = Object.hasOwn(raw, "inputValid") ? raw["inputValid"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "explicitConsent") ? raw["explicitConsent"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "checkSelection", inputValid: p0, explicitConsent: p1 }; }
    if (type === "checkParties") { const r0 = Object.hasOwn(raw, "senderMatches") ? raw["senderMatches"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "differentPeople") ? raw["differentPeople"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "differentMembers") ? raw["differentMembers"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "checkParties", senderMatches: p0, differentPeople: p1, differentMembers: p2 }; }
    if (type === "checkPhoto") { const r0 = Object.hasOwn(raw, "currentPhoto") ? raw["currentPhoto"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkPhoto", currentPhoto: p0 }; }
    if (type === "resolveNotice") { const r0 = Object.hasOwn(raw, "readyNotice") ? raw["readyNotice"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "resolveNotice", readyNotice: p0 }; }
    if (type === "recordSelection") return { type: "recordSelection" };
    if (type === "screenSelection") { const r0 = Object.hasOwn(raw, "screenOutcome") ? raw["screenOutcome"] : undefined; const p0 = (r0 === "ReleasePhoto" || r0 === "HoldForStaff" || r0 === "RetryScreen") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "now") ? raw["now"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "deadline") ? raw["deadline"] : undefined; const p2 = typeof r2 === "number" && Number.isSafeInteger(r2) ? r2 + 0 : undefined; if (p2 === undefined) return undefined; return { type: "screenSelection", screenOutcome: p0, now: p1, deadline: p2 }; }
    if (type === "recordReview") { const r0 = Object.hasOwn(raw, "choice") ? raw["choice"] : undefined; const p0 = (r0 === "ApprovePhoto" || r0 === "RejectPhoto" || r0 === "KeepPending") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "reviewerAuthorized") ? raw["reviewerAuthorized"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "currentItem") ? raw["currentItem"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "itemLive") ? raw["itemLive"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; return { type: "recordReview", choice: p0, reviewerAuthorized: p1, currentItem: p2, itemLive: p3 }; }
    if (type === "revokeSelection") { const r0 = Object.hasOwn(raw, "ownerMatches") ? raw["ownerMatches"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "revokeSelection", ownerMatches: p0 }; }
    if (type === "expireSelection") { const r0 = Object.hasOwn(raw, "now") ? raw["now"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "deadline") ? raw["deadline"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; return { type: "expireSelection", now: p0, deadline: p1 }; }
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
export function parseState(x: unknown): PhotoSelection | undefined {
  try {
    const parse_PhotoSelection = (v: unknown): PhotoSelection | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 2) return undefined; const f0_r0 = adapter_field_photoRelayReview(o0, "phase"); const f0_v0 = (f0_r0 === "Selecting" || f0_r0 === "CheckingParties" || f0_r0 === "CheckingPhoto" || f0_r0 === "ResolvingNotice" || f0_r0 === "ReadyToStore" || f0_r0 === "StoredSelection" || f0_r0 === "SelectionRefused") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_photoRelayReview(o0, "review"); const f0_v1 = (f0_r1 === "ScreeningReview" || f0_r1 === "PendingReview" || f0_r1 === "ApprovedReview" || f0_r1 === "RejectedReview" || f0_r1 === "RevokedReview" || f0_r1 === "ExpiredReview") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; return { phase: f0_v0, review: f0_v1 }; };
    const parsed: PhotoSelection | undefined = parse_PhotoSelection(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): PhotoSelection {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_photoRelayReview(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}
