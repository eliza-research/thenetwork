// GENERATED from spec/photosCheckPage.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Check my photo before it goes to my match / The page reads the token from the fragment once and opens the link only for a well-formed token (spec/photosCheckPage.md) */
export type ProposalScreen = "ProposalOpening" | "ProposalBadLink" | "ProposalOpenFailed" | "ProposalShown" | "ProposalPicking" | "ProposalSent" | "ProposalClosed" | "ProposalLapsed" | "ProposalChanged" | "ProposalRefused" | "ProposalOtherDevice";
/** Story: Check my photo before it goes to my match / The page reads the token from the fragment once and opens the link only for a well-formed token (spec/photosCheckPage.md) */
export type ProposalPending = "ProposalIdle" | "ProposalLoading" | "ProposalSending" | "ProposalChoosing";
/** Story: Check my photo before it goes to my match / The page reads the token from the fragment once and opens the link only for a well-formed token (spec/photosCheckPage.md) */
export type ProposalError = "ProposalNoError" | "ProposalPickCount" | "ProposalUnreachable" | "ProposalRequestFailed";
/** Story: Check my photo before it goes to my match / The page reads the token from the fragment once and opens the link only for a well-formed token (spec/photosCheckPage.md) */
export interface PhotoCheck { screen: ProposalScreen; pending: ProposalPending; error: ProposalError; linkOpen: boolean; photoCount: number; proposedCount: number; picked: number; seen: boolean }
/** Story: Check my photo before it goes to my match / The open answer shows the proposal, the photos to choose from, or why the link does not work (spec/photosCheckPage.md) */
export type CheckOpenAnswerKind = "CheckOpenShown" | "CheckOpenGone" | "CheckOpenExpired" | "CheckOpenOtherDevice" | "CheckOpenInvalid" | "CheckOpenUnreachable";
/** Story: Check my photo before it goes to my match / The open answer shows the proposal, the photos to choose from, or why the link does not work (spec/photosCheckPage.md) */
export interface CheckOpenAnswer { kind: CheckOpenAnswerKind; photoCount: number; proposedCount: number }
/** Story: Check my photo before it goes to my match / The answer to "Send" or "Choose these" decides between sent, a new proposal, changed, timed out, refused and closed (spec/photosCheckPage.md) */
export type CheckAnswerKind = "CheckOffered" | "CheckProposed" | "CheckChanged" | "CheckLapsed" | "CheckRefused" | "CheckClosed" | "CheckOtherDevice" | "CheckInvalid" | "CheckUnreachable";
/** Story: Check my photo before it goes to my match / The answer to "Send" or "Choose these" decides between sent, a new proposal, changed, timed out, refused and closed (spec/photosCheckPage.md) */
export interface CheckAnswer { kind: CheckAnswerKind; proposedCount: number }
/** Story: Check my photo before it goes to my match / The page reads the token from the fragment once and opens the link only for a well-formed token (spec/photosCheckPage.md) */
export type ProposalEndedProposalScreen = Extract<ProposalScreen, "ProposalBadLink" | "ProposalSent" | "ProposalClosed" | "ProposalLapsed" | "ProposalChanged" | "ProposalRefused" | "ProposalOtherDevice">;
/** Story: Check my photo before it goes to my match / The answer to "Send" or "Choose these" decides between sent, a new proposal, changed, timed out, refused and closed (spec/photosCheckPage.md) */
export type AnswerEndsTheStepCheckAnswerKind = Extract<CheckAnswerKind, "CheckChanged" | "CheckLapsed" | "CheckRefused" | "CheckClosed" | "CheckOtherDevice">;

/** One variant per transition in the spec. */
export type Event =
  | { type: "readCheckLink"; tokenWellFormed: boolean }
  | { type: "answerOpen"; opened: CheckOpenAnswer }
  | { type: "retryOpen" }
  | { type: "seeProposal"; loaded: boolean }
  | { type: "sendProposal" }
  | { type: "showOthers" }
  | { type: "pickPhotos"; picked: number }
  | { type: "choosePicked" }
  | { type: "answerCheck"; answer: CheckAnswer };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/photosCheckPage.md","transitions":{"readCheckLink":"Story: Check my photo before it goes to my match / The page reads the token from the fragment once and opens the link only for a well-formed token","answerOpen":"Story: Check my photo before it goes to my match / The open answer shows the proposal, the photos to choose from, or why the link does not work","retryOpen":"Story: Check my photo before it goes to my match / The open answer shows the proposal, the photos to choose from, or why the link does not work","seeProposal":"Story: Check my photo before it goes to my match / The page sends only the proposal that the person saw, and only when the person taps \"Send\"","sendProposal":"Story: Check my photo before it goes to my match / The page sends only the proposal that the person saw, and only when the person taps \"Send\"","showOthers":"Story: Check my photo before it goes to my match / \"Not this one\" lets the person choose 1 to 3 other photos, and the page shows the new proposal before any send","pickPhotos":"Story: Check my photo before it goes to my match / \"Not this one\" lets the person choose 1 to 3 other photos, and the page shows the new proposal before any send","choosePicked":"Story: Check my photo before it goes to my match / \"Not this one\" lets the person choose 1 to 3 other photos, and the page shows the new proposal before any send","answerCheck":"Story: Check my photo before it goes to my match / The answer to \"Send\" or \"Choose these\" decides between sent, a new proposal, changed, timed out, refused and closed"},"guards":{"readCheckLink":"Story: Check my photo before it goes to my match / The page reads the token from the fragment once and opens the link only for a well-formed token","answerOpen":"Story: Check my photo before it goes to my match / The open answer shows the proposal, the photos to choose from, or why the link does not work","retryOpen":"Story: Check my photo before it goes to my match / The open answer shows the proposal, the photos to choose from, or why the link does not work","seeProposal":"Story: Check my photo before it goes to my match / The page sends only the proposal that the person saw, and only when the person taps \"Send\"","sendProposal":"Story: Check my photo before it goes to my match / The page sends only the proposal that the person saw, and only when the person taps \"Send\"","showOthers":"Story: Check my photo before it goes to my match / \"Not this one\" lets the person choose 1 to 3 other photos, and the page shows the new proposal before any send","pickPhotos":"Story: Check my photo before it goes to my match / \"Not this one\" lets the person choose 1 to 3 other photos, and the page shows the new proposal before any send","choosePicked":"Story: Check my photo before it goes to my match / \"Not this one\" lets the person choose 1 to 3 other photos, and the page shows the new proposal before any send","answerCheck":"Story: Check my photo before it goes to my match / The answer to \"Send\" or \"Choose these\" decides between sent, a new proposal, changed, timed out, refused and closed"},"schemas":{"ProposalScreen":"Story: Check my photo before it goes to my match / The page reads the token from the fragment once and opens the link only for a well-formed token","ProposalPending":"Story: Check my photo before it goes to my match / The page reads the token from the fragment once and opens the link only for a well-formed token","ProposalError":"Story: Check my photo before it goes to my match / The page reads the token from the fragment once and opens the link only for a well-formed token","PhotoCheck":"Story: Check my photo before it goes to my match / The page reads the token from the fragment once and opens the link only for a well-formed token","CheckOpenAnswerKind":"Story: Check my photo before it goes to my match / The open answer shows the proposal, the photos to choose from, or why the link does not work","CheckOpenAnswer":"Story: Check my photo before it goes to my match / The open answer shows the proposal, the photos to choose from, or why the link does not work","CheckAnswerKind":"Story: Check my photo before it goes to my match / The answer to \"Send\" or \"Choose these\" decides between sent, a new proposal, changed, timed out, refused and closed","CheckAnswer":"Story: Check my photo before it goes to my match / The answer to \"Send\" or \"Choose these\" decides between sent, a new proposal, changed, timed out, refused and closed","ProposalEndedProposalScreen":"Story: Check my photo before it goes to my match / The page reads the token from the fragment once and opens the link only for a well-formed token","AnswerEndsTheStepCheckAnswerKind":"Story: Check my photo before it goes to my match / The answer to \"Send\" or \"Choose these\" decides between sent, a new proposal, changed, timed out, refused and closed"}};

/** Story: Check my photo before it goes to my match / The page reads the token from the fragment once and opens the link only for a well-formed token (spec/photosCheckPage.md) */
export const initial: PhotoCheck = { screen: "ProposalOpening", pending: "ProposalIdle", error: "ProposalNoError", linkOpen: false, photoCount: 0, proposedCount: 0, picked: 0, seen: false };
/** Story: Check my photo before it goes to my match / The page reads the token from the fragment once and opens the link only for a well-formed token (spec/photosCheckPage.md) */
export const checkSlotsMax: number = 6;
/** Story: Check my photo before it goes to my match / The page reads the token from the fragment once and opens the link only for a well-formed token (spec/photosCheckPage.md) */
export const checkSetMax: number = 3;

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: PhotoCheck): boolean {
  return alwaysEndedScreensCloseTheLink(current) && alwaysLoadingOnlyWhileOpening(current) && alwaysShownHoldsOneToThree(current) && alwaysPhotosOnlyOnTheStep(current) && alwaysSeenOnlyOnTheProposal(current) && alwaysSendingNeedsASeenProposal(current) && alwaysChoosingNeedsAFittingPick(current) && alwaysPickedWithinThePhotos(current) && alwaysSendOnlyOnAnOpenLink(current);
}

/** Story: Check my photo before it goes to my match / The page reads the token from the fragment once and opens the link only for a well-formed token (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function proposalEnded(screen: ProposalScreen): boolean {
  return screen === "ProposalBadLink" || screen === "ProposalSent" || screen === "ProposalClosed" || screen === "ProposalLapsed" || screen === "ProposalChanged" || screen === "ProposalRefused" || screen === "ProposalOtherDevice";
}

/** Story: Check my photo before it goes to my match / The page reads the token from the fragment once and opens the link only for a well-formed token (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function canReadCheckLink(page: PhotoCheck): boolean {
  return page.screen === "ProposalOpening" && page.pending === "ProposalIdle" && !page.linkOpen;
}

/** Story: Check my photo before it goes to my match / The page reads the token from the fragment once and opens the link only for a well-formed token (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function readCheckLink(page: PhotoCheck, tokenWellFormed: boolean): PhotoCheck {
  //@ ensures (inv(page) && canReadCheckLink(page)) ==> alwaysEndedScreensCloseTheLink(\result)
  //@ ensures (inv(page) && canReadCheckLink(page)) ==> alwaysLoadingOnlyWhileOpening(\result)
  //@ ensures (inv(page) && canReadCheckLink(page)) ==> alwaysShownHoldsOneToThree(\result)
  //@ ensures (inv(page) && canReadCheckLink(page)) ==> alwaysPhotosOnlyOnTheStep(\result)
  //@ ensures (inv(page) && canReadCheckLink(page)) ==> alwaysSeenOnlyOnTheProposal(\result)
  //@ ensures (inv(page) && canReadCheckLink(page)) ==> alwaysSendingNeedsASeenProposal(\result)
  //@ ensures (inv(page) && canReadCheckLink(page)) ==> alwaysChoosingNeedsAFittingPick(\result)
  //@ ensures (inv(page) && canReadCheckLink(page)) ==> alwaysPickedWithinThePhotos(\result)
  //@ ensures (inv(page) && canReadCheckLink(page)) ==> alwaysSendOnlyOnAnOpenLink(\result)
  //@ ensures (inv(page) && canReadCheckLink(page)) ==> stepOnlyTheSendTapSends(page, "readCheckLink", \result)
  //@ ensures (inv(page) && canReadCheckLink(page)) ==> stepANewProposalIsSeenAgain(page, \result)
  //@ ensures (inv(page) && canReadCheckLink(page)) ==> stepOneRequestAtATime(page, \result)
  //@ ensures (inv(page) && canReadCheckLink(page)) ==> stepSentOnlyAfterTheSendTap(page, "readCheckLink", \result)
  //@ ensures (inv(page) && canReadCheckLink(page)) ==> stepEndedStepNeverChanges(page, \result)
  //@ ensures (inv(page) && canReadCheckLink(page)) ==> stepLinkNeverReopens(page, \result)
  return tokenWellFormed ? ({ ...page, pending: "ProposalLoading", linkOpen: true } as PhotoCheck) : ({ ...page, screen: "ProposalBadLink", linkOpen: false } as PhotoCheck);
}

/** Story: Check my photo before it goes to my match / The page reads the token from the fragment once and opens the link only for a well-formed token (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function alwaysEndedScreensCloseTheLink(page: PhotoCheck): boolean {
  return !proposalEnded(page.screen) || !page.linkOpen;
}

/** Story: Check my photo before it goes to my match / The page reads the token from the fragment once and opens the link only for a well-formed token (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function alwaysLoadingOnlyWhileOpening(page: PhotoCheck): boolean {
  return !(page.pending === "ProposalLoading") || (page.screen === "ProposalOpening" && page.linkOpen);
}

/** Story: Check my photo before it goes to my match / The open answer shows the proposal, the photos to choose from, or why the link does not work (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function photosFit(photoCount: number): boolean {
  return photoCount >= 1 && photoCount <= checkSlotsMax;
}

/** Story: Check my photo before it goes to my match / The open answer shows the proposal, the photos to choose from, or why the link does not work (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function proposalFits(photoCount: number, proposedCount: number): boolean {
  return photosFit(photoCount) && proposedCount >= 1 && proposedCount <= checkSetMax && proposedCount <= photoCount;
}

/** Story: Check my photo before it goes to my match / The open answer shows the proposal, the photos to choose from, or why the link does not work (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function screenForOpen(kind: CheckOpenAnswerKind, photoCount: number, proposedCount: number): ProposalScreen {
  return kind === "CheckOpenShown" ? (proposalFits(photoCount, proposedCount) ? "ProposalShown" : (photosFit(photoCount) && proposedCount === 0 ? "ProposalPicking" : "ProposalOpenFailed")) : (kind === "CheckOpenGone" ? "ProposalClosed" : (kind === "CheckOpenExpired" ? "ProposalLapsed" : (kind === "CheckOpenOtherDevice" ? "ProposalOtherDevice" : "ProposalOpenFailed")));
}

/** Story: Check my photo before it goes to my match / The open answer shows the proposal, the photos to choose from, or why the link does not work (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function openErrorFor(kind: CheckOpenAnswerKind, photoCount: number, proposedCount: number): ProposalError {
  return screenForOpen(kind, photoCount, proposedCount) !== "ProposalOpenFailed" ? "ProposalNoError" : (kind === "CheckOpenUnreachable" ? "ProposalUnreachable" : "ProposalRequestFailed");
}

/** Story: Check my photo before it goes to my match / The open answer shows the proposal, the photos to choose from, or why the link does not work (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function canAnswerOpen(page: PhotoCheck): boolean {
  return page.pending === "ProposalLoading";
}

/** Story: Check my photo before it goes to my match / The open answer shows the proposal, the photos to choose from, or why the link does not work (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function answerOpen(page: PhotoCheck, opened: CheckOpenAnswer): PhotoCheck {
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> alwaysEndedScreensCloseTheLink(\result)
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> alwaysLoadingOnlyWhileOpening(\result)
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> alwaysShownHoldsOneToThree(\result)
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> alwaysPhotosOnlyOnTheStep(\result)
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> alwaysSeenOnlyOnTheProposal(\result)
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> alwaysSendingNeedsASeenProposal(\result)
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> alwaysChoosingNeedsAFittingPick(\result)
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> alwaysPickedWithinThePhotos(\result)
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> alwaysSendOnlyOnAnOpenLink(\result)
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> stepOnlyTheSendTapSends(page, "answerOpen", \result)
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> stepANewProposalIsSeenAgain(page, \result)
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> stepOneRequestAtATime(page, \result)
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> stepSentOnlyAfterTheSendTap(page, "answerOpen", \result)
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> stepEndedStepNeverChanges(page, \result)
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> stepLinkNeverReopens(page, \result)
  const local_0: ProposalScreen = screenForOpen(opened.kind, opened.photoCount, opened.proposedCount);
  const local_1 = local_0 === "ProposalShown" || local_0 === "ProposalPicking";
  return { ...page, screen: local_0, pending: "ProposalIdle", error: openErrorFor(opened.kind, opened.photoCount, opened.proposedCount), linkOpen: !proposalEnded(local_0), photoCount: local_1 ? opened.photoCount : 0, proposedCount: local_0 === "ProposalShown" ? opened.proposedCount : 0, picked: 0, seen: false };
}

/** Story: Check my photo before it goes to my match / The open answer shows the proposal, the photos to choose from, or why the link does not work (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function canRetryOpen(page: PhotoCheck): boolean {
  return page.screen === "ProposalOpenFailed" && page.pending === "ProposalIdle" && page.linkOpen;
}

/** Story: Check my photo before it goes to my match / The open answer shows the proposal, the photos to choose from, or why the link does not work (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function retryOpen(page: PhotoCheck): PhotoCheck {
  //@ ensures (inv(page) && canRetryOpen(page)) ==> alwaysEndedScreensCloseTheLink(\result)
  //@ ensures (inv(page) && canRetryOpen(page)) ==> alwaysLoadingOnlyWhileOpening(\result)
  //@ ensures (inv(page) && canRetryOpen(page)) ==> alwaysShownHoldsOneToThree(\result)
  //@ ensures (inv(page) && canRetryOpen(page)) ==> alwaysPhotosOnlyOnTheStep(\result)
  //@ ensures (inv(page) && canRetryOpen(page)) ==> alwaysSeenOnlyOnTheProposal(\result)
  //@ ensures (inv(page) && canRetryOpen(page)) ==> alwaysSendingNeedsASeenProposal(\result)
  //@ ensures (inv(page) && canRetryOpen(page)) ==> alwaysChoosingNeedsAFittingPick(\result)
  //@ ensures (inv(page) && canRetryOpen(page)) ==> alwaysPickedWithinThePhotos(\result)
  //@ ensures (inv(page) && canRetryOpen(page)) ==> alwaysSendOnlyOnAnOpenLink(\result)
  //@ ensures (inv(page) && canRetryOpen(page)) ==> stepOnlyTheSendTapSends(page, "retryOpen", \result)
  //@ ensures (inv(page) && canRetryOpen(page)) ==> stepANewProposalIsSeenAgain(page, \result)
  //@ ensures (inv(page) && canRetryOpen(page)) ==> stepOneRequestAtATime(page, \result)
  //@ ensures (inv(page) && canRetryOpen(page)) ==> stepSentOnlyAfterTheSendTap(page, "retryOpen", \result)
  //@ ensures (inv(page) && canRetryOpen(page)) ==> stepEndedStepNeverChanges(page, \result)
  //@ ensures (inv(page) && canRetryOpen(page)) ==> stepLinkNeverReopens(page, \result)
  return { ...page, screen: "ProposalOpening", pending: "ProposalLoading", error: "ProposalNoError" };
}

/** Story: Check my photo before it goes to my match / The open answer shows the proposal, the photos to choose from, or why the link does not work (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function lawEmptyProposalOpensThePicker(photoCount: number): boolean {
  //@ ensures \result === true
  return !photosFit(photoCount) || screenForOpen("CheckOpenShown", photoCount, 0) === "ProposalPicking";
}

/** Story: Check my photo before it goes to my match / The open answer shows the proposal, the photos to choose from, or why the link does not work (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function lawProposalNeverAboveThree(photoCount: number, proposedCount: number): boolean {
  //@ ensures \result === true
  return !(screenForOpen("CheckOpenShown", photoCount, proposedCount) === "ProposalShown") || (proposedCount >= 1 && proposedCount <= checkSetMax && proposedCount <= photoCount);
}

/** Story: Check my photo before it goes to my match / The open answer shows the proposal, the photos to choose from, or why the link does not work (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function lawOnlyAShownAnswerShowsPhotos(kind: CheckOpenAnswerKind, photoCount: number, proposedCount: number): boolean {
  //@ ensures \result === true
  return !(screenForOpen(kind, photoCount, proposedCount) === "ProposalShown" || screenForOpen(kind, photoCount, proposedCount) === "ProposalPicking") || kind === "CheckOpenShown";
}

/** Story: Check my photo before it goes to my match / The open answer shows the proposal, the photos to choose from, or why the link does not work (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function lawOpenFailureShowsAnError(kind: CheckOpenAnswerKind, photoCount: number, proposedCount: number): boolean {
  //@ ensures \result === true
  return (screenForOpen(kind, photoCount, proposedCount) === "ProposalOpenFailed") === (openErrorFor(kind, photoCount, proposedCount) !== "ProposalNoError");
}

/** Story: Check my photo before it goes to my match / The open answer shows the proposal, the photos to choose from, or why the link does not work (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function alwaysShownHoldsOneToThree(page: PhotoCheck): boolean {
  return !(page.screen === "ProposalShown") || proposalFits(page.photoCount, page.proposedCount);
}

/** Story: Check my photo before it goes to my match / The open answer shows the proposal, the photos to choose from, or why the link does not work (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function alwaysPhotosOnlyOnTheStep(page: PhotoCheck): boolean {
  return !(page.photoCount > 0) || (page.screen === "ProposalShown" || page.screen === "ProposalPicking");
}

/** Story: Check my photo before it goes to my match / The page sends only the proposal that the person saw, and only when the person taps "Send" (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function canSeeProposal(page: PhotoCheck): boolean {
  return page.screen === "ProposalShown" && page.pending === "ProposalIdle";
}

/** Story: Check my photo before it goes to my match / The page sends only the proposal that the person saw, and only when the person taps "Send" (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function seeProposal(page: PhotoCheck, loaded: boolean): PhotoCheck {
  //@ ensures (inv(page) && canSeeProposal(page)) ==> alwaysEndedScreensCloseTheLink(\result)
  //@ ensures (inv(page) && canSeeProposal(page)) ==> alwaysLoadingOnlyWhileOpening(\result)
  //@ ensures (inv(page) && canSeeProposal(page)) ==> alwaysShownHoldsOneToThree(\result)
  //@ ensures (inv(page) && canSeeProposal(page)) ==> alwaysPhotosOnlyOnTheStep(\result)
  //@ ensures (inv(page) && canSeeProposal(page)) ==> alwaysSeenOnlyOnTheProposal(\result)
  //@ ensures (inv(page) && canSeeProposal(page)) ==> alwaysSendingNeedsASeenProposal(\result)
  //@ ensures (inv(page) && canSeeProposal(page)) ==> alwaysChoosingNeedsAFittingPick(\result)
  //@ ensures (inv(page) && canSeeProposal(page)) ==> alwaysPickedWithinThePhotos(\result)
  //@ ensures (inv(page) && canSeeProposal(page)) ==> alwaysSendOnlyOnAnOpenLink(\result)
  //@ ensures (inv(page) && canSeeProposal(page)) ==> stepOnlyTheSendTapSends(page, "seeProposal", \result)
  //@ ensures (inv(page) && canSeeProposal(page)) ==> stepANewProposalIsSeenAgain(page, \result)
  //@ ensures (inv(page) && canSeeProposal(page)) ==> stepOneRequestAtATime(page, \result)
  //@ ensures (inv(page) && canSeeProposal(page)) ==> stepSentOnlyAfterTheSendTap(page, "seeProposal", \result)
  //@ ensures (inv(page) && canSeeProposal(page)) ==> stepEndedStepNeverChanges(page, \result)
  //@ ensures (inv(page) && canSeeProposal(page)) ==> stepLinkNeverReopens(page, \result)
  return { ...page, seen: loaded };
}

/** Story: Check my photo before it goes to my match / The page sends only the proposal that the person saw, and only when the person taps "Send" (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function canSendProposal(page: PhotoCheck): boolean {
  return page.screen === "ProposalShown" && page.pending === "ProposalIdle" && page.linkOpen && page.seen && proposalFits(page.photoCount, page.proposedCount);
}

/** Story: Check my photo before it goes to my match / The page sends only the proposal that the person saw, and only when the person taps "Send" (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function sendProposal(page: PhotoCheck): PhotoCheck {
  //@ ensures (inv(page) && canSendProposal(page)) ==> alwaysEndedScreensCloseTheLink(\result)
  //@ ensures (inv(page) && canSendProposal(page)) ==> alwaysLoadingOnlyWhileOpening(\result)
  //@ ensures (inv(page) && canSendProposal(page)) ==> alwaysShownHoldsOneToThree(\result)
  //@ ensures (inv(page) && canSendProposal(page)) ==> alwaysPhotosOnlyOnTheStep(\result)
  //@ ensures (inv(page) && canSendProposal(page)) ==> alwaysSeenOnlyOnTheProposal(\result)
  //@ ensures (inv(page) && canSendProposal(page)) ==> alwaysSendingNeedsASeenProposal(\result)
  //@ ensures (inv(page) && canSendProposal(page)) ==> alwaysChoosingNeedsAFittingPick(\result)
  //@ ensures (inv(page) && canSendProposal(page)) ==> alwaysPickedWithinThePhotos(\result)
  //@ ensures (inv(page) && canSendProposal(page)) ==> alwaysSendOnlyOnAnOpenLink(\result)
  //@ ensures (inv(page) && canSendProposal(page)) ==> stepOnlyTheSendTapSends(page, "sendProposal", \result)
  //@ ensures (inv(page) && canSendProposal(page)) ==> stepANewProposalIsSeenAgain(page, \result)
  //@ ensures (inv(page) && canSendProposal(page)) ==> stepOneRequestAtATime(page, \result)
  //@ ensures (inv(page) && canSendProposal(page)) ==> stepSentOnlyAfterTheSendTap(page, "sendProposal", \result)
  //@ ensures (inv(page) && canSendProposal(page)) ==> stepEndedStepNeverChanges(page, \result)
  //@ ensures (inv(page) && canSendProposal(page)) ==> stepLinkNeverReopens(page, \result)
  return { ...page, pending: "ProposalSending", error: "ProposalNoError" };
}

/** Story: Check my photo before it goes to my match / The page sends only the proposal that the person saw, and only when the person taps "Send" (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function alwaysSeenOnlyOnTheProposal(page: PhotoCheck): boolean {
  return !page.seen || page.screen === "ProposalShown";
}

/** Story: Check my photo before it goes to my match / The page sends only the proposal that the person saw, and only when the person taps "Send" (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function alwaysSendingNeedsASeenProposal(page: PhotoCheck): boolean {
  return !(page.pending === "ProposalSending") || (page.screen === "ProposalShown" && page.seen && page.linkOpen && proposalFits(page.photoCount, page.proposedCount));
}

/** Story: Check my photo before it goes to my match / The page sends only the proposal that the person saw, and only when the person taps "Send" (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function stepOnlyTheSendTapSends(before: PhotoCheck, via: string, after: PhotoCheck): boolean {
  return !(after.pending === "ProposalSending" && before.pending !== "ProposalSending") || (via === "sendProposal" && before.seen);
}

/** Story: Check my photo before it goes to my match / The page sends only the proposal that the person saw, and only when the person taps "Send" (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function stepANewProposalIsSeenAgain(before: PhotoCheck, after: PhotoCheck): boolean {
  return !(after.screen === "ProposalShown" && before.screen !== "ProposalShown") || !after.seen;
}

/** Story: Check my photo before it goes to my match / "Not this one" lets the person choose 1 to 3 other photos, and the page shows the new proposal before any send (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function pickFits(photoCount: number, picked: number): boolean {
  return picked >= 1 && picked <= checkSetMax && picked <= photoCount;
}

/** Story: Check my photo before it goes to my match / "Not this one" lets the person choose 1 to 3 other photos, and the page shows the new proposal before any send (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function canShowOthers(page: PhotoCheck): boolean {
  return page.screen === "ProposalShown" && page.pending === "ProposalIdle";
}

/** Story: Check my photo before it goes to my match / "Not this one" lets the person choose 1 to 3 other photos, and the page shows the new proposal before any send (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function showOthers(page: PhotoCheck): PhotoCheck {
  //@ ensures (inv(page) && canShowOthers(page)) ==> alwaysEndedScreensCloseTheLink(\result)
  //@ ensures (inv(page) && canShowOthers(page)) ==> alwaysLoadingOnlyWhileOpening(\result)
  //@ ensures (inv(page) && canShowOthers(page)) ==> alwaysShownHoldsOneToThree(\result)
  //@ ensures (inv(page) && canShowOthers(page)) ==> alwaysPhotosOnlyOnTheStep(\result)
  //@ ensures (inv(page) && canShowOthers(page)) ==> alwaysSeenOnlyOnTheProposal(\result)
  //@ ensures (inv(page) && canShowOthers(page)) ==> alwaysSendingNeedsASeenProposal(\result)
  //@ ensures (inv(page) && canShowOthers(page)) ==> alwaysChoosingNeedsAFittingPick(\result)
  //@ ensures (inv(page) && canShowOthers(page)) ==> alwaysPickedWithinThePhotos(\result)
  //@ ensures (inv(page) && canShowOthers(page)) ==> alwaysSendOnlyOnAnOpenLink(\result)
  //@ ensures (inv(page) && canShowOthers(page)) ==> stepOnlyTheSendTapSends(page, "showOthers", \result)
  //@ ensures (inv(page) && canShowOthers(page)) ==> stepANewProposalIsSeenAgain(page, \result)
  //@ ensures (inv(page) && canShowOthers(page)) ==> stepOneRequestAtATime(page, \result)
  //@ ensures (inv(page) && canShowOthers(page)) ==> stepSentOnlyAfterTheSendTap(page, "showOthers", \result)
  //@ ensures (inv(page) && canShowOthers(page)) ==> stepEndedStepNeverChanges(page, \result)
  //@ ensures (inv(page) && canShowOthers(page)) ==> stepLinkNeverReopens(page, \result)
  return { ...page, screen: "ProposalPicking", picked: 0, seen: false, error: "ProposalNoError" };
}

/** Story: Check my photo before it goes to my match / "Not this one" lets the person choose 1 to 3 other photos, and the page shows the new proposal before any send (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function canPickPhotos(page: PhotoCheck, picked: number): boolean {
  return page.screen === "ProposalPicking" && page.pending === "ProposalIdle" && picked >= 0 && picked <= page.photoCount;
}

/** Story: Check my photo before it goes to my match / "Not this one" lets the person choose 1 to 3 other photos, and the page shows the new proposal before any send (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function pickPhotos(page: PhotoCheck, picked: number): PhotoCheck {
  //@ ensures (inv(page) && canPickPhotos(page, picked)) ==> alwaysEndedScreensCloseTheLink(\result)
  //@ ensures (inv(page) && canPickPhotos(page, picked)) ==> alwaysLoadingOnlyWhileOpening(\result)
  //@ ensures (inv(page) && canPickPhotos(page, picked)) ==> alwaysShownHoldsOneToThree(\result)
  //@ ensures (inv(page) && canPickPhotos(page, picked)) ==> alwaysPhotosOnlyOnTheStep(\result)
  //@ ensures (inv(page) && canPickPhotos(page, picked)) ==> alwaysSeenOnlyOnTheProposal(\result)
  //@ ensures (inv(page) && canPickPhotos(page, picked)) ==> alwaysSendingNeedsASeenProposal(\result)
  //@ ensures (inv(page) && canPickPhotos(page, picked)) ==> alwaysChoosingNeedsAFittingPick(\result)
  //@ ensures (inv(page) && canPickPhotos(page, picked)) ==> alwaysPickedWithinThePhotos(\result)
  //@ ensures (inv(page) && canPickPhotos(page, picked)) ==> alwaysSendOnlyOnAnOpenLink(\result)
  //@ ensures (inv(page) && canPickPhotos(page, picked)) ==> stepOnlyTheSendTapSends(page, "pickPhotos", \result)
  //@ ensures (inv(page) && canPickPhotos(page, picked)) ==> stepANewProposalIsSeenAgain(page, \result)
  //@ ensures (inv(page) && canPickPhotos(page, picked)) ==> stepOneRequestAtATime(page, \result)
  //@ ensures (inv(page) && canPickPhotos(page, picked)) ==> stepSentOnlyAfterTheSendTap(page, "pickPhotos", \result)
  //@ ensures (inv(page) && canPickPhotos(page, picked)) ==> stepEndedStepNeverChanges(page, \result)
  //@ ensures (inv(page) && canPickPhotos(page, picked)) ==> stepLinkNeverReopens(page, \result)
  return { ...page, picked: picked, error: picked > checkSetMax ? "ProposalPickCount" : "ProposalNoError" };
}

/** Story: Check my photo before it goes to my match / "Not this one" lets the person choose 1 to 3 other photos, and the page shows the new proposal before any send (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function canChoosePicked(page: PhotoCheck): boolean {
  return page.screen === "ProposalPicking" && page.pending === "ProposalIdle" && page.linkOpen;
}

/** Story: Check my photo before it goes to my match / "Not this one" lets the person choose 1 to 3 other photos, and the page shows the new proposal before any send (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function choosePicked(page: PhotoCheck): PhotoCheck {
  //@ ensures (inv(page) && canChoosePicked(page)) ==> alwaysEndedScreensCloseTheLink(\result)
  //@ ensures (inv(page) && canChoosePicked(page)) ==> alwaysLoadingOnlyWhileOpening(\result)
  //@ ensures (inv(page) && canChoosePicked(page)) ==> alwaysShownHoldsOneToThree(\result)
  //@ ensures (inv(page) && canChoosePicked(page)) ==> alwaysPhotosOnlyOnTheStep(\result)
  //@ ensures (inv(page) && canChoosePicked(page)) ==> alwaysSeenOnlyOnTheProposal(\result)
  //@ ensures (inv(page) && canChoosePicked(page)) ==> alwaysSendingNeedsASeenProposal(\result)
  //@ ensures (inv(page) && canChoosePicked(page)) ==> alwaysChoosingNeedsAFittingPick(\result)
  //@ ensures (inv(page) && canChoosePicked(page)) ==> alwaysPickedWithinThePhotos(\result)
  //@ ensures (inv(page) && canChoosePicked(page)) ==> alwaysSendOnlyOnAnOpenLink(\result)
  //@ ensures (inv(page) && canChoosePicked(page)) ==> stepOnlyTheSendTapSends(page, "choosePicked", \result)
  //@ ensures (inv(page) && canChoosePicked(page)) ==> stepANewProposalIsSeenAgain(page, \result)
  //@ ensures (inv(page) && canChoosePicked(page)) ==> stepOneRequestAtATime(page, \result)
  //@ ensures (inv(page) && canChoosePicked(page)) ==> stepSentOnlyAfterTheSendTap(page, "choosePicked", \result)
  //@ ensures (inv(page) && canChoosePicked(page)) ==> stepEndedStepNeverChanges(page, \result)
  //@ ensures (inv(page) && canChoosePicked(page)) ==> stepLinkNeverReopens(page, \result)
  return pickFits(page.photoCount, page.picked) ? ({ ...page, pending: "ProposalChoosing", error: "ProposalNoError" } as PhotoCheck) : ({ ...page, error: "ProposalPickCount" } as PhotoCheck);
}

/** Story: Check my photo before it goes to my match / "Not this one" lets the person choose 1 to 3 other photos, and the page shows the new proposal before any send (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function lawPickOutsideOneToThreeIsNeverSent(photoCount: number, picked: number): boolean {
  //@ ensures \result === true
  return !(picked < 1 || picked > checkSetMax) || !pickFits(photoCount, picked);
}

/** Story: Check my photo before it goes to my match / "Not this one" lets the person choose 1 to 3 other photos, and the page shows the new proposal before any send (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function alwaysChoosingNeedsAFittingPick(page: PhotoCheck): boolean {
  return !(page.pending === "ProposalChoosing") || (page.screen === "ProposalPicking" && pickFits(page.photoCount, page.picked) && page.linkOpen);
}

/** Story: Check my photo before it goes to my match / "Not this one" lets the person choose 1 to 3 other photos, and the page shows the new proposal before any send (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function alwaysPickedWithinThePhotos(page: PhotoCheck): boolean {
  return page.picked >= 0 && page.picked <= page.photoCount;
}

/** Story: Check my photo before it goes to my match / "Not this one" lets the person choose 1 to 3 other photos, and the page shows the new proposal before any send (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function stepOneRequestAtATime(before: PhotoCheck, after: PhotoCheck): boolean {
  return !(after.pending !== "ProposalIdle" && after.pending !== before.pending) || before.pending === "ProposalIdle";
}

/** Story: Check my photo before it goes to my match / The answer to "Send" or "Choose these" decides between sent, a new proposal, changed, timed out, refused and closed (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function endedScreenFor(answerKind: CheckAnswerKind): ProposalScreen {
  return answerKind === "CheckChanged" ? "ProposalChanged" : (answerKind === "CheckLapsed" ? "ProposalLapsed" : (answerKind === "CheckRefused" ? "ProposalRefused" : (answerKind === "CheckClosed" ? "ProposalClosed" : (answerKind === "CheckOtherDevice" ? "ProposalOtherDevice" : "ProposalOpening"))));
}

/** Story: Check my photo before it goes to my match / The answer to "Send" or "Choose these" decides between sent, a new proposal, changed, timed out, refused and closed (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function answerEndsTheStep(answerKind: CheckAnswerKind): boolean {
  return endedScreenFor(answerKind) !== "ProposalOpening";
}

/** Story: Check my photo before it goes to my match / The answer to "Send" or "Choose these" decides between sent, a new proposal, changed, timed out, refused and closed (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function canAnswerCheck(page: PhotoCheck): boolean {
  return page.pending === "ProposalSending" || page.pending === "ProposalChoosing";
}

/** Story: Check my photo before it goes to my match / The answer to "Send" or "Choose these" decides between sent, a new proposal, changed, timed out, refused and closed (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function answerCheck(page: PhotoCheck, answer: CheckAnswer): PhotoCheck {
  //@ ensures (inv(page) && canAnswerCheck(page)) ==> alwaysEndedScreensCloseTheLink(\result)
  //@ ensures (inv(page) && canAnswerCheck(page)) ==> alwaysLoadingOnlyWhileOpening(\result)
  //@ ensures (inv(page) && canAnswerCheck(page)) ==> alwaysShownHoldsOneToThree(\result)
  //@ ensures (inv(page) && canAnswerCheck(page)) ==> alwaysPhotosOnlyOnTheStep(\result)
  //@ ensures (inv(page) && canAnswerCheck(page)) ==> alwaysSeenOnlyOnTheProposal(\result)
  //@ ensures (inv(page) && canAnswerCheck(page)) ==> alwaysSendingNeedsASeenProposal(\result)
  //@ ensures (inv(page) && canAnswerCheck(page)) ==> alwaysChoosingNeedsAFittingPick(\result)
  //@ ensures (inv(page) && canAnswerCheck(page)) ==> alwaysPickedWithinThePhotos(\result)
  //@ ensures (inv(page) && canAnswerCheck(page)) ==> alwaysSendOnlyOnAnOpenLink(\result)
  //@ ensures (inv(page) && canAnswerCheck(page)) ==> stepOnlyTheSendTapSends(page, "answerCheck", \result)
  //@ ensures (inv(page) && canAnswerCheck(page)) ==> stepANewProposalIsSeenAgain(page, \result)
  //@ ensures (inv(page) && canAnswerCheck(page)) ==> stepOneRequestAtATime(page, \result)
  //@ ensures (inv(page) && canAnswerCheck(page)) ==> stepSentOnlyAfterTheSendTap(page, "answerCheck", \result)
  //@ ensures (inv(page) && canAnswerCheck(page)) ==> stepEndedStepNeverChanges(page, \result)
  //@ ensures (inv(page) && canAnswerCheck(page)) ==> stepLinkNeverReopens(page, \result)
  const local_2: PhotoCheck = { ...page, pending: "ProposalIdle" };
  const local_3: PhotoCheck = { ...local_2, linkOpen: false, photoCount: 0, proposedCount: 0, picked: 0, seen: false, error: "ProposalNoError" };
  return answer.kind === "CheckOffered" && page.pending === "ProposalSending" ? ({ ...local_3, screen: "ProposalSent" } as PhotoCheck) : (answer.kind === "CheckProposed" && proposalFits(page.photoCount, answer.proposedCount) ? ({ ...local_2, screen: "ProposalShown", proposedCount: answer.proposedCount, picked: 0, seen: false, error: "ProposalNoError" } as PhotoCheck) : (answerEndsTheStep(answer.kind) ? ({ ...local_3, screen: endedScreenFor(answer.kind) } as PhotoCheck) : (answer.kind === "CheckUnreachable" ? ({ ...local_2, error: "ProposalUnreachable" } as PhotoCheck) : ({ ...local_2, error: "ProposalRequestFailed" } as PhotoCheck))));
}

/** Story: Check my photo before it goes to my match / The answer to "Send" or "Choose these" decides between sent, a new proposal, changed, timed out, refused and closed (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function lawEveryEndingAnswerIsAnEndedScreen(answerKind: CheckAnswerKind): boolean {
  //@ ensures \result === true
  return !answerEndsTheStep(answerKind) || proposalEnded(endedScreenFor(answerKind));
}

/** Story: Check my photo before it goes to my match / The answer to "Send" or "Choose these" decides between sent, a new proposal, changed, timed out, refused and closed (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function lawRetryAnswersKeepTheStep(answerKind: CheckAnswerKind): boolean {
  //@ ensures \result === true
  return !(answerKind === "CheckUnreachable" || answerKind === "CheckInvalid") || !answerEndsTheStep(answerKind);
}

/** Story: Check my photo before it goes to my match / The answer to "Send" or "Choose these" decides between sent, a new proposal, changed, timed out, refused and closed (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function stepSentOnlyAfterTheSendTap(before: PhotoCheck, via: string, after: PhotoCheck): boolean {
  return !(after.screen === "ProposalSent" && before.screen !== "ProposalSent") || (via === "answerCheck" && before.pending === "ProposalSending" && before.seen);
}

/** Story: Check my photo before it goes to my match / The answer to "Send" or "Choose these" decides between sent, a new proposal, changed, timed out, refused and closed (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function stepEndedStepNeverChanges(before: PhotoCheck, after: PhotoCheck): boolean {
  return !proposalEnded(before.screen) || equal_photosCheckPage(after, before);
}

/** Story: A closed proposal sends nothing / An ended step never opens again (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function photoCheckOffersSend(page: PhotoCheck): boolean {
  return canSendProposal(page);
}

/** Story: A closed proposal sends nothing / An ended step never opens again (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function alwaysSendOnlyOnAnOpenLink(page: PhotoCheck): boolean {
  return !photoCheckOffersSend(page) || page.linkOpen;
}

/** Story: A closed proposal sends nothing / An ended step never opens again (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function stepLinkNeverReopens(before: PhotoCheck, after: PhotoCheck): boolean {
  return !(!before.linkOpen && before.screen !== "ProposalOpening") || !after.linkOpen;
}

/** Story: Reach every outcome / A person can send, choose other photos, and see each closed step and each error (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function sometimesWaitingForThePhotos(page: PhotoCheck): boolean {
  return page.screen === "ProposalShown" && !page.seen;
}

/** Story: Reach every outcome / A person can send, choose other photos, and see each closed step and each error (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function sometimesReadyToSend(page: PhotoCheck): boolean {
  return canSendProposal(page);
}

/** Story: Reach every outcome / A person can send, choose other photos, and see each closed step and each error (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function sometimesSending(page: PhotoCheck): boolean {
  return page.pending === "ProposalSending";
}

/** Story: Reach every outcome / A person can send, choose other photos, and see each closed step and each error (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function sometimesSent(page: PhotoCheck): boolean {
  return page.screen === "ProposalSent";
}

/** Story: Reach every outcome / A person can send, choose other photos, and see each closed step and each error (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function sometimesPicking(page: PhotoCheck): boolean {
  return page.screen === "ProposalPicking" && page.picked >= 1;
}

/** Story: Reach every outcome / A person can send, choose other photos, and see each closed step and each error (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function sometimesChoosing(page: PhotoCheck): boolean {
  return page.pending === "ProposalChoosing";
}

/** Story: Reach every outcome / A person can send, choose other photos, and see each closed step and each error (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function sometimesPickCount(page: PhotoCheck): boolean {
  return page.error === "ProposalPickCount";
}

/** Story: Reach every outcome / A person can send, choose other photos, and see each closed step and each error (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function sometimesNewProposalAfterAPick(page: PhotoCheck): boolean {
  return page.screen === "ProposalShown" && page.proposedCount === 3;
}

/** Story: Reach every outcome / A person can send, choose other photos, and see each closed step and each error (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function sometimesClosed(page: PhotoCheck): boolean {
  return page.screen === "ProposalClosed";
}

/** Story: Reach every outcome / A person can send, choose other photos, and see each closed step and each error (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function sometimesLapsed(page: PhotoCheck): boolean {
  return page.screen === "ProposalLapsed";
}

/** Story: Reach every outcome / A person can send, choose other photos, and see each closed step and each error (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function sometimesChanged(page: PhotoCheck): boolean {
  return page.screen === "ProposalChanged";
}

/** Story: Reach every outcome / A person can send, choose other photos, and see each closed step and each error (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function sometimesRefused(page: PhotoCheck): boolean {
  return page.screen === "ProposalRefused";
}

/** Story: Reach every outcome / A person can send, choose other photos, and see each closed step and each error (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function sometimesOtherDevice(page: PhotoCheck): boolean {
  return page.screen === "ProposalOtherDevice";
}

/** Story: Reach every outcome / A person can send, choose other photos, and see each closed step and each error (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function sometimesBadLink(page: PhotoCheck): boolean {
  return page.screen === "ProposalBadLink";
}

/** Story: Reach every outcome / A person can send, choose other photos, and see each closed step and each error (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function sometimesOpenFailed(page: PhotoCheck): boolean {
  return page.screen === "ProposalOpenFailed" && page.error === "ProposalUnreachable";
}

/** Story: Reach every outcome / A person can send, choose other photos, and see each closed step and each error (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function sometimesUnreachableOnTheProposal(page: PhotoCheck): boolean {
  return page.screen === "ProposalShown" && page.error === "ProposalUnreachable" && page.seen;
}

/** Story: Reach every outcome / A person can send, choose other photos, and see each closed step and each error (spec/photosCheckPage.md) @throws {never} */
//@ pure
export function sometimesRequestFailed(page: PhotoCheck): boolean {
  return page.error === "ProposalRequestFailed" && page.linkOpen;
}

function adapter_field_photosCheckPage(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: PhotoCheck, event: Event): boolean {
  if (event.type === "readCheckLink") return canReadCheckLink(current);
  if (event.type === "answerOpen") return canAnswerOpen(current);
  if (event.type === "retryOpen") return canRetryOpen(current);
  if (event.type === "seeProposal") return canSeeProposal(current);
  if (event.type === "sendProposal") return canSendProposal(current);
  if (event.type === "showOthers") return canShowOthers(current);
  if (event.type === "pickPhotos") return canPickPhotos(current, event.picked);
  if (event.type === "choosePicked") return canChoosePicked(current);
  if (event.type === "answerCheck") return canAnswerCheck(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: PhotoCheck, event: Event): PhotoCheck {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "readCheckLink") return canReadCheckLink(current) ? readCheckLink(current, event.tokenWellFormed) : current;
  if (event.type === "answerOpen") return canAnswerOpen(current) ? answerOpen(current, event.opened) : current;
  if (event.type === "retryOpen") return canRetryOpen(current) ? retryOpen(current) : current;
  if (event.type === "seeProposal") return canSeeProposal(current) ? seeProposal(current, event.loaded) : current;
  if (event.type === "sendProposal") return canSendProposal(current) ? sendProposal(current) : current;
  if (event.type === "showOthers") return canShowOthers(current) ? showOthers(current) : current;
  if (event.type === "pickPhotos") return canPickPhotos(current, event.picked) ? pickPhotos(current, event.picked) : current;
  if (event.type === "choosePicked") return canChoosePicked(current) ? choosePicked(current) : current;
  if (event.type === "answerCheck") return canAnswerCheck(current) ? answerCheck(current, event.answer) : current;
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
    const parse_CheckOpenAnswer = (v: unknown): CheckOpenAnswer | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const f0_r0 = Object.hasOwn(o0, "kind") ? o0["kind"] : undefined; const f0_v0 = (f0_r0 === "CheckOpenShown" || f0_r0 === "CheckOpenGone" || f0_r0 === "CheckOpenExpired" || f0_r0 === "CheckOpenOtherDevice" || f0_r0 === "CheckOpenInvalid" || f0_r0 === "CheckOpenUnreachable") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "photoCount") ? o0["photoCount"] : undefined; const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "proposedCount") ? o0["proposedCount"] : undefined; const f0_v2 = typeof f0_r2 === "number" && Number.isSafeInteger(f0_r2) ? f0_r2 + 0 : undefined; if (f0_v2 === undefined) return undefined; return { kind: f0_v0, photoCount: f0_v1, proposedCount: f0_v2 }; };
    const parse_CheckAnswer = (v: unknown): CheckAnswer | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const f0_r0 = Object.hasOwn(o0, "kind") ? o0["kind"] : undefined; const f0_v0 = (f0_r0 === "CheckOffered" || f0_r0 === "CheckProposed" || f0_r0 === "CheckChanged" || f0_r0 === "CheckLapsed" || f0_r0 === "CheckRefused" || f0_r0 === "CheckClosed" || f0_r0 === "CheckOtherDevice" || f0_r0 === "CheckInvalid" || f0_r0 === "CheckUnreachable") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "proposedCount") ? o0["proposedCount"] : undefined; const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; return { kind: f0_v0, proposedCount: f0_v1 }; };
    if (type === "readCheckLink") { const r0 = Object.hasOwn(raw, "tokenWellFormed") ? raw["tokenWellFormed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "readCheckLink", tokenWellFormed: p0 }; }
    if (type === "answerOpen") { const r0 = Object.hasOwn(raw, "opened") ? raw["opened"] : undefined; const p0 = parse_CheckOpenAnswer(r0); if (p0 === undefined) return undefined; return { type: "answerOpen", opened: p0 }; }
    if (type === "retryOpen") return { type: "retryOpen" };
    if (type === "seeProposal") { const r0 = Object.hasOwn(raw, "loaded") ? raw["loaded"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "seeProposal", loaded: p0 }; }
    if (type === "sendProposal") return { type: "sendProposal" };
    if (type === "showOthers") return { type: "showOthers" };
    if (type === "pickPhotos") { const r0 = Object.hasOwn(raw, "picked") ? raw["picked"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; return { type: "pickPhotos", picked: p0 }; }
    if (type === "choosePicked") return { type: "choosePicked" };
    if (type === "answerCheck") { const r0 = Object.hasOwn(raw, "answer") ? raw["answer"] : undefined; const p0 = parse_CheckAnswer(r0); if (p0 === undefined) return undefined; return { type: "answerCheck", answer: p0 }; }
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
export function parseState(x: unknown): PhotoCheck | undefined {
  try {
    const parse_PhotoCheck = (v: unknown): PhotoCheck | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 8) return undefined; const f0_r0 = adapter_field_photosCheckPage(o0, "screen"); const f0_v0 = (f0_r0 === "ProposalOpening" || f0_r0 === "ProposalBadLink" || f0_r0 === "ProposalOpenFailed" || f0_r0 === "ProposalShown" || f0_r0 === "ProposalPicking" || f0_r0 === "ProposalSent" || f0_r0 === "ProposalClosed" || f0_r0 === "ProposalLapsed" || f0_r0 === "ProposalChanged" || f0_r0 === "ProposalRefused" || f0_r0 === "ProposalOtherDevice") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_photosCheckPage(o0, "pending"); const f0_v1 = (f0_r1 === "ProposalIdle" || f0_r1 === "ProposalLoading" || f0_r1 === "ProposalSending" || f0_r1 === "ProposalChoosing") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_photosCheckPage(o0, "error"); const f0_v2 = (f0_r2 === "ProposalNoError" || f0_r2 === "ProposalPickCount" || f0_r2 === "ProposalUnreachable" || f0_r2 === "ProposalRequestFailed") ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_photosCheckPage(o0, "linkOpen"); const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_photosCheckPage(o0, "photoCount"); const f0_v4 = typeof f0_r4 === "number" && Number.isSafeInteger(f0_r4) ? f0_r4 + 0 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_photosCheckPage(o0, "proposedCount"); const f0_v5 = typeof f0_r5 === "number" && Number.isSafeInteger(f0_r5) ? f0_r5 + 0 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = adapter_field_photosCheckPage(o0, "picked"); const f0_v6 = typeof f0_r6 === "number" && Number.isSafeInteger(f0_r6) ? f0_r6 + 0 : undefined; if (f0_v6 === undefined) return undefined; const f0_r7 = adapter_field_photosCheckPage(o0, "seen"); const f0_v7 = typeof f0_r7 === "boolean" ? f0_r7 : undefined; if (f0_v7 === undefined) return undefined; return { screen: f0_v0, pending: f0_v1, error: f0_v2, linkOpen: f0_v3, photoCount: f0_v4, proposedCount: f0_v5, picked: f0_v6, seen: f0_v7 }; };
    const parsed: PhotoCheck | undefined = parse_PhotoCheck(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): PhotoCheck {
  //@ ensures inv(\result)
  return initial;
}

/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set). @throws {never} */
export function equal_photosCheckPage(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equal_photosCheckPage(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => Object.hasOwn(b, k) && equal_photosCheckPage((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
