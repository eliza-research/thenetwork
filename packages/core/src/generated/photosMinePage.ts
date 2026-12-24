// GENERATED from spec/photosMinePage.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: See which matches have my photos and take one back / The page reads the token from the fragment once and asks for the list only for a well-formed token (spec/photosMinePage.md) */
export type HoldingsScreen = "HoldingsOpening" | "HoldingsList" | "HoldingsEmpty" | "HoldingsTimedOut" | "HoldingsUnavailable" | "HoldingsOtherPhone" | "HoldingsOpenFailed";
/** Story: See which matches have my photos and take one back / The page reads the token from the fragment once and asks for the list only for a well-formed token (spec/photosMinePage.md) */
export type HoldingsPending = "HoldingsIdle" | "HoldingsReading" | "HoldingsTakingBack";
/** Story: See which matches have my photos and take one back / The page reads the token from the fragment once and asks for the list only for a well-formed token (spec/photosMinePage.md) */
export type HoldingsNotice = "HoldingsNoNotice" | "HoldingsUnreachable" | "HoldingsFailed";
/** Story: See which matches have my photos and take one back / The page reads the token from the fragment once and asks for the list only for a well-formed token (spec/photosMinePage.md) */
export interface PhotoHoldingsPage { screen: HoldingsScreen; pending: HoldingsPending; notice: HoldingsNotice; linkHeld: boolean; photos: number; grants: number; takenBack: number }
/** Story: See which matches have my photos and take one back / The open answer decides between the list, the empty list, a closed link and a retry (spec/photosMinePage.md) */
export type OpenKind = "OpenListed" | "OpenUnavailable" | "OpenTimedOut" | "OpenOtherPhone" | "OpenUnreachable" | "OpenFailed";
/** Story: See which matches have my photos and take one back / The open answer decides between the list, the empty list, a closed link and a retry (spec/photosMinePage.md) */
export interface OpenAnswer { kind: OpenKind; photos: number; grants: number }
/** Story: See which matches have my photos and take one back / Each share shows who has the photo and how far the offer is, and never whether it was opened (spec/photosMinePage.md) */
export type GrantWire = "WireAsked" | "WireChecking" | "WireReady" | "WireOpened" | "WireTakenBack" | "WireUnknown";
/** Story: See which matches have my photos and take one back / Each share shows who has the photo and how far the offer is, and never whether it was opened (spec/photosMinePage.md) */
export type GrantAccess = "GrantAsked" | "GrantChecking" | "GrantReady" | "GrantShared" | "GrantWasTakenBack";
/** Story: See which matches have my photos and take one back / Each share shows who has the photo and how far the offer is, and never whether it was opened (spec/photosMinePage.md) */
export type GrantMark = "GrantOpen" | "GrantTakingBack" | "GrantTakenBack" | "GrantClosed";
/** Story: See which matches have my photos and take one back / Each photo shows its image only from its own answer (spec/photosMinePage.md) */
export type ImageKind = "ImageShown" | "ImageMissing" | "ImageTimedOut" | "ImageUnavailable" | "ImageOtherPhone";
/** Story: See which matches have my photos and take one back / Each photo shows its image only from its own answer (spec/photosMinePage.md) */
export type PhotoTile = "TileLoading" | "TileShown" | "TileMissing";
/** Story: See which matches have my photos and take one back / The person takes back one share at a time, and only the server's answer marks it taken back (spec/photosMinePage.md) */
export type TakeBackKind = "TakeBackDone" | "TakeBackNothingOpen" | "TakeBackTimedOut" | "TakeBackUnavailable" | "TakeBackOtherPhone" | "TakeBackUnreachable" | "TakeBackFailed";
/** Story: See which matches have my photos and take one back / The page reads the token from the fragment once and asks for the list only for a well-formed token (spec/photosMinePage.md) */
export type HoldingsClosedHoldingsScreen = Extract<HoldingsScreen, "HoldingsEmpty" | "HoldingsTimedOut" | "HoldingsUnavailable" | "HoldingsOtherPhone">;
/** Story: See which matches have my photos and take one back / Each share shows who has the photo and how far the offer is, and never whether it was opened (spec/photosMinePage.md) */
export type GrantCanBeTakenBackGrantAccess = Extract<GrantAccess, "GrantAsked" | "GrantChecking" | "GrantReady" | "GrantShared">;
/** Story: See which matches have my photos and take one back / Each photo shows its image only from its own answer (spec/photosMinePage.md) */
export type ImageClosesThePageImageKind = Extract<ImageKind, "ImageTimedOut" | "ImageUnavailable" | "ImageOtherPhone">;

/** One variant per transition in the spec. */
export type Event =
  | { type: "openHoldingsPage"; tokenWellFormed: boolean }
  | { type: "answerOpen"; opened: OpenAnswer }
  | { type: "retryOpen" }
  | { type: "answerImage"; imageAnswer: ImageKind }
  | { type: "takeBack" }
  | { type: "answerTakeBack"; takeBackAnswer: TakeBackKind }
  | { type: "reopenAfterTakeBack" };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/photosMinePage.md","transitions":{"openHoldingsPage":"Story: See which matches have my photos and take one back / The page reads the token from the fragment once and asks for the list only for a well-formed token","answerOpen":"Story: See which matches have my photos and take one back / The open answer decides between the list, the empty list, a closed link and a retry","retryOpen":"Story: See which matches have my photos and take one back / The open answer decides between the list, the empty list, a closed link and a retry","answerImage":"Story: See which matches have my photos and take one back / Each photo shows its image only from its own answer","takeBack":"Story: See which matches have my photos and take one back / The person takes back one share at a time, and only the server's answer marks it taken back","answerTakeBack":"Story: See which matches have my photos and take one back / The person takes back one share at a time, and only the server's answer marks it taken back","reopenAfterTakeBack":"Story: See which matches have my photos and take one back / The person takes back one share at a time, and only the server's answer marks it taken back"},"guards":{"openHoldingsPage":"Story: See which matches have my photos and take one back / The page reads the token from the fragment once and asks for the list only for a well-formed token","answerOpen":"Story: See which matches have my photos and take one back / The open answer decides between the list, the empty list, a closed link and a retry","retryOpen":"Story: See which matches have my photos and take one back / The open answer decides between the list, the empty list, a closed link and a retry","answerImage":"Story: See which matches have my photos and take one back / Each photo shows its image only from its own answer","takeBack":"Story: See which matches have my photos and take one back / The person takes back one share at a time, and only the server's answer marks it taken back","answerTakeBack":"Story: See which matches have my photos and take one back / The person takes back one share at a time, and only the server's answer marks it taken back","reopenAfterTakeBack":"Story: See which matches have my photos and take one back / The person takes back one share at a time, and only the server's answer marks it taken back"},"schemas":{"HoldingsScreen":"Story: See which matches have my photos and take one back / The page reads the token from the fragment once and asks for the list only for a well-formed token","HoldingsPending":"Story: See which matches have my photos and take one back / The page reads the token from the fragment once and asks for the list only for a well-formed token","HoldingsNotice":"Story: See which matches have my photos and take one back / The page reads the token from the fragment once and asks for the list only for a well-formed token","PhotoHoldingsPage":"Story: See which matches have my photos and take one back / The page reads the token from the fragment once and asks for the list only for a well-formed token","OpenKind":"Story: See which matches have my photos and take one back / The open answer decides between the list, the empty list, a closed link and a retry","OpenAnswer":"Story: See which matches have my photos and take one back / The open answer decides between the list, the empty list, a closed link and a retry","GrantWire":"Story: See which matches have my photos and take one back / Each share shows who has the photo and how far the offer is, and never whether it was opened","GrantAccess":"Story: See which matches have my photos and take one back / Each share shows who has the photo and how far the offer is, and never whether it was opened","GrantMark":"Story: See which matches have my photos and take one back / Each share shows who has the photo and how far the offer is, and never whether it was opened","ImageKind":"Story: See which matches have my photos and take one back / Each photo shows its image only from its own answer","PhotoTile":"Story: See which matches have my photos and take one back / Each photo shows its image only from its own answer","TakeBackKind":"Story: See which matches have my photos and take one back / The person takes back one share at a time, and only the server's answer marks it taken back","HoldingsClosedHoldingsScreen":"Story: See which matches have my photos and take one back / The page reads the token from the fragment once and asks for the list only for a well-formed token","GrantCanBeTakenBackGrantAccess":"Story: See which matches have my photos and take one back / Each share shows who has the photo and how far the offer is, and never whether it was opened","ImageClosesThePageImageKind":"Story: See which matches have my photos and take one back / Each photo shows its image only from its own answer"}};

/** Story: See which matches have my photos and take one back / The page reads the token from the fragment once and asks for the list only for a well-formed token (spec/photosMinePage.md) */
export const initial: PhotoHoldingsPage = { screen: "HoldingsOpening", pending: "HoldingsIdle", notice: "HoldingsNoNotice", linkHeld: false, photos: 0, grants: 0, takenBack: 0 };
/** Story: See which matches have my photos and take one back / The page reads the token from the fragment once and asks for the list only for a well-formed token (spec/photosMinePage.md) */
export const holdingsPhotoMax: number = 6;

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: PhotoHoldingsPage): boolean {
  return alwaysClosedScreensDropTheLink(current) && alwaysReadingHoldsTheLink(current) && alwaysListHasAPhotoAndTheLink(current) && alwaysOnlyTheListHasPhotos(current) && alwaysRetryHoldsTheLink(current) && alwaysTakeBackOnlyOnTheList(current) && alwaysCountsNeverNegative(current) && alwaysNoticeOnlyWithTheLink(current);
}

/** Story: See which matches have my photos and take one back / The page reads the token from the fragment once and asks for the list only for a well-formed token (spec/photosMinePage.md) @throws {never} */
//@ pure
export function canOpenHoldingsPage(page: PhotoHoldingsPage): boolean {
  return page.screen === "HoldingsOpening" && page.pending === "HoldingsIdle" && !page.linkHeld;
}

/** Story: See which matches have my photos and take one back / The page reads the token from the fragment once and asks for the list only for a well-formed token (spec/photosMinePage.md) @throws {never} */
//@ pure
export function openHoldingsPage(page: PhotoHoldingsPage, tokenWellFormed: boolean): PhotoHoldingsPage {
  //@ ensures (inv(page) && canOpenHoldingsPage(page)) ==> alwaysClosedScreensDropTheLink(\result)
  //@ ensures (inv(page) && canOpenHoldingsPage(page)) ==> alwaysReadingHoldsTheLink(\result)
  //@ ensures (inv(page) && canOpenHoldingsPage(page)) ==> alwaysListHasAPhotoAndTheLink(\result)
  //@ ensures (inv(page) && canOpenHoldingsPage(page)) ==> alwaysOnlyTheListHasPhotos(\result)
  //@ ensures (inv(page) && canOpenHoldingsPage(page)) ==> alwaysRetryHoldsTheLink(\result)
  //@ ensures (inv(page) && canOpenHoldingsPage(page)) ==> alwaysTakeBackOnlyOnTheList(\result)
  //@ ensures (inv(page) && canOpenHoldingsPage(page)) ==> alwaysCountsNeverNegative(\result)
  //@ ensures (inv(page) && canOpenHoldingsPage(page)) ==> alwaysNoticeOnlyWithTheLink(\result)
  //@ ensures (inv(page) && canOpenHoldingsPage(page)) ==> stepReopenOnlyAfterATakeBack(page, "openHoldingsPage", \result)
  //@ ensures (inv(page) && canOpenHoldingsPage(page)) ==> stepOneTakeBackAtATime(page, "openHoldingsPage", \result)
  //@ ensures (inv(page) && canOpenHoldingsPage(page)) ==> stepTakenBackOnlyFromTheAnswer(page, "openHoldingsPage", \result)
  //@ ensures (inv(page) && canOpenHoldingsPage(page)) ==> stepSharesNeverGrow(page, "openHoldingsPage", \result)
  //@ ensures (inv(page) && canOpenHoldingsPage(page)) ==> stepClosedLinkNeverReopens(page, \result)
  return tokenWellFormed ? ({ ...page, pending: "HoldingsReading", linkHeld: true } as PhotoHoldingsPage) : ({ ...page, screen: "HoldingsUnavailable", linkHeld: false } as PhotoHoldingsPage);
}

/** Story: See which matches have my photos and take one back / The page reads the token from the fragment once and asks for the list only for a well-formed token (spec/photosMinePage.md) @throws {never} */
//@ pure
export function holdingsClosed(screen: HoldingsScreen): boolean {
  return screen === "HoldingsEmpty" || screen === "HoldingsTimedOut" || screen === "HoldingsUnavailable" || screen === "HoldingsOtherPhone";
}

/** Story: See which matches have my photos and take one back / The page reads the token from the fragment once and asks for the list only for a well-formed token (spec/photosMinePage.md) @throws {never} */
//@ pure
export function alwaysClosedScreensDropTheLink(page: PhotoHoldingsPage): boolean {
  return !holdingsClosed(page.screen) || (!page.linkHeld && page.pending === "HoldingsIdle");
}

/** Story: See which matches have my photos and take one back / The page reads the token from the fragment once and asks for the list only for a well-formed token (spec/photosMinePage.md) @throws {never} */
//@ pure
export function alwaysReadingHoldsTheLink(page: PhotoHoldingsPage): boolean {
  return !(page.pending === "HoldingsReading") || (page.linkHeld && page.screen === "HoldingsOpening");
}

/** Story: See which matches have my photos and take one back / The open answer decides between the list, the empty list, a closed link and a retry (spec/photosMinePage.md) @throws {never} */
//@ pure
export function photosShown(count: number): number {
  return count < 0 ? 0 : (count > holdingsPhotoMax ? holdingsPhotoMax : count);
}

/** Story: See which matches have my photos and take one back / The open answer decides between the list, the empty list, a closed link and a retry (spec/photosMinePage.md) @throws {never} */
//@ pure
export function grantsShown(photos: number, grants: number): number {
  return photosShown(photos) === 0 || grants < 0 ? 0 : grants;
}

/** Story: See which matches have my photos and take one back / The open answer decides between the list, the empty list, a closed link and a retry (spec/photosMinePage.md) @throws {never} */
//@ pure
export function closedScreenFor(kind: OpenKind): HoldingsScreen {
  return kind === "OpenTimedOut" ? "HoldingsTimedOut" : (kind === "OpenOtherPhone" ? "HoldingsOtherPhone" : "HoldingsUnavailable");
}

/** Story: See which matches have my photos and take one back / The open answer decides between the list, the empty list, a closed link and a retry (spec/photosMinePage.md) @throws {never} */
//@ pure
export function canAnswerOpen(page: PhotoHoldingsPage): boolean {
  return page.pending === "HoldingsReading";
}

/** Story: See which matches have my photos and take one back / The open answer decides between the list, the empty list, a closed link and a retry (spec/photosMinePage.md) @throws {never} */
//@ pure
export function answerOpen(page: PhotoHoldingsPage, opened: OpenAnswer): PhotoHoldingsPage {
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> alwaysClosedScreensDropTheLink(\result)
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> alwaysReadingHoldsTheLink(\result)
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> alwaysListHasAPhotoAndTheLink(\result)
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> alwaysOnlyTheListHasPhotos(\result)
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> alwaysRetryHoldsTheLink(\result)
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> alwaysTakeBackOnlyOnTheList(\result)
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> alwaysCountsNeverNegative(\result)
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> alwaysNoticeOnlyWithTheLink(\result)
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> stepReopenOnlyAfterATakeBack(page, "answerOpen", \result)
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> stepOneTakeBackAtATime(page, "answerOpen", \result)
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> stepTakenBackOnlyFromTheAnswer(page, "answerOpen", \result)
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> stepSharesNeverGrow(page, "answerOpen", \result)
  //@ ensures (inv(page) && canAnswerOpen(page)) ==> stepClosedLinkNeverReopens(page, \result)
  const local_0: PhotoHoldingsPage = { ...page, pending: "HoldingsIdle", notice: "HoldingsNoNotice" };
  const local_1 = photosShown(opened.photos);
  return opened.kind === "OpenListed" && local_1 >= 1 ? ({ ...local_0, screen: "HoldingsList", photos: local_1, grants: grantsShown(opened.photos, opened.grants), takenBack: 0 } as PhotoHoldingsPage) : (opened.kind === "OpenListed" ? ({ ...local_0, screen: "HoldingsEmpty", linkHeld: false, photos: 0, grants: 0, takenBack: 0 } as PhotoHoldingsPage) : (opened.kind === "OpenUnreachable" ? ({ ...local_0, screen: "HoldingsOpenFailed", notice: "HoldingsUnreachable" } as PhotoHoldingsPage) : (opened.kind === "OpenFailed" ? ({ ...local_0, screen: "HoldingsOpenFailed", notice: "HoldingsFailed" } as PhotoHoldingsPage) : ({ ...local_0, screen: closedScreenFor(opened.kind), linkHeld: false, photos: 0, grants: 0, takenBack: 0 } as PhotoHoldingsPage))));
}

/** Story: See which matches have my photos and take one back / The open answer decides between the list, the empty list, a closed link and a retry (spec/photosMinePage.md) @throws {never} */
//@ pure
export function canRetryOpen(page: PhotoHoldingsPage): boolean {
  return page.screen === "HoldingsOpenFailed" && page.pending === "HoldingsIdle" && page.linkHeld;
}

/** Story: See which matches have my photos and take one back / The open answer decides between the list, the empty list, a closed link and a retry (spec/photosMinePage.md) @throws {never} */
//@ pure
export function retryOpen(page: PhotoHoldingsPage): PhotoHoldingsPage {
  //@ ensures (inv(page) && canRetryOpen(page)) ==> alwaysClosedScreensDropTheLink(\result)
  //@ ensures (inv(page) && canRetryOpen(page)) ==> alwaysReadingHoldsTheLink(\result)
  //@ ensures (inv(page) && canRetryOpen(page)) ==> alwaysListHasAPhotoAndTheLink(\result)
  //@ ensures (inv(page) && canRetryOpen(page)) ==> alwaysOnlyTheListHasPhotos(\result)
  //@ ensures (inv(page) && canRetryOpen(page)) ==> alwaysRetryHoldsTheLink(\result)
  //@ ensures (inv(page) && canRetryOpen(page)) ==> alwaysTakeBackOnlyOnTheList(\result)
  //@ ensures (inv(page) && canRetryOpen(page)) ==> alwaysCountsNeverNegative(\result)
  //@ ensures (inv(page) && canRetryOpen(page)) ==> alwaysNoticeOnlyWithTheLink(\result)
  //@ ensures (inv(page) && canRetryOpen(page)) ==> stepReopenOnlyAfterATakeBack(page, "retryOpen", \result)
  //@ ensures (inv(page) && canRetryOpen(page)) ==> stepOneTakeBackAtATime(page, "retryOpen", \result)
  //@ ensures (inv(page) && canRetryOpen(page)) ==> stepTakenBackOnlyFromTheAnswer(page, "retryOpen", \result)
  //@ ensures (inv(page) && canRetryOpen(page)) ==> stepSharesNeverGrow(page, "retryOpen", \result)
  //@ ensures (inv(page) && canRetryOpen(page)) ==> stepClosedLinkNeverReopens(page, \result)
  return { ...page, screen: "HoldingsOpening", pending: "HoldingsReading", notice: "HoldingsNoNotice" };
}

/** Story: See which matches have my photos and take one back / The open answer decides between the list, the empty list, a closed link and a retry (spec/photosMinePage.md) @throws {never} */
//@ pure
export function lawPhotosShownFitTheLimit(count: number): boolean {
  //@ ensures \result === true
  return photosShown(count) >= 0 && photosShown(count) <= holdingsPhotoMax;
}

/** Story: See which matches have my photos and take one back / The open answer decides between the list, the empty list, a closed link and a retry (spec/photosMinePage.md) @throws {never} */
//@ pure
export function lawNoPhotoMeansNoShare(grants: number): boolean {
  //@ ensures \result === true
  return grantsShown(0, grants) === 0;
}

/** Story: See which matches have my photos and take one back / The open answer decides between the list, the empty list, a closed link and a retry (spec/photosMinePage.md) @throws {never} */
//@ pure
export function lawOnlyAListOpensTheList(page: PhotoHoldingsPage, opened: OpenAnswer): boolean {
  //@ ensures \result === true
  return !(canAnswerOpen(page) && answerOpen(page, opened).screen === "HoldingsList") || opened.kind === "OpenListed";
}

/** Story: See which matches have my photos and take one back / The open answer decides between the list, the empty list, a closed link and a retry (spec/photosMinePage.md) @throws {never} */
//@ pure
export function lawRetryKindsKeepTheLink(page: PhotoHoldingsPage, opened: OpenAnswer): boolean {
  //@ ensures \result === true
  return !(canAnswerOpen(page) && page.linkHeld && (opened.kind === "OpenUnreachable" || opened.kind === "OpenFailed")) || (answerOpen(page, opened).linkHeld === page.linkHeld && canRetryOpen(answerOpen(page, opened)));
}

/** Story: See which matches have my photos and take one back / The open answer decides between the list, the empty list, a closed link and a retry (spec/photosMinePage.md) @throws {never} */
//@ pure
export function alwaysListHasAPhotoAndTheLink(page: PhotoHoldingsPage): boolean {
  return !(page.screen === "HoldingsList") || (page.photos >= 1 && page.photos <= holdingsPhotoMax && page.linkHeld);
}

/** Story: See which matches have my photos and take one back / The open answer decides between the list, the empty list, a closed link and a retry (spec/photosMinePage.md) @throws {never} */
//@ pure
export function alwaysOnlyTheListHasPhotos(page: PhotoHoldingsPage): boolean {
  return !(page.screen !== "HoldingsList") || (page.photos === 0 && page.grants === 0 && page.takenBack === 0);
}

/** Story: See which matches have my photos and take one back / The open answer decides between the list, the empty list, a closed link and a retry (spec/photosMinePage.md) @throws {never} */
//@ pure
export function alwaysRetryHoldsTheLink(page: PhotoHoldingsPage): boolean {
  return !(page.screen === "HoldingsOpenFailed") || (page.linkHeld && page.notice !== "HoldingsNoNotice");
}

/** Story: See which matches have my photos and take one back / Each share shows who has the photo and how far the offer is, and never whether it was opened (spec/photosMinePage.md) @throws {never} */
//@ pure
export function grantAccessOf(wire: GrantWire): GrantAccess {
  return wire === "WireAsked" ? "GrantAsked" : (wire === "WireChecking" ? "GrantChecking" : (wire === "WireReady" || wire === "WireOpened" ? "GrantReady" : (wire === "WireTakenBack" ? "GrantWasTakenBack" : "GrantShared")));
}

/** Story: See which matches have my photos and take one back / Each share shows who has the photo and how far the offer is, and never whether it was opened (spec/photosMinePage.md) @throws {never} */
//@ pure
export function grantCanBeTakenBack(access: GrantAccess): boolean {
  return access !== "GrantWasTakenBack";
}

/** Story: See which matches have my photos and take one back / Each share shows who has the photo and how far the offer is, and never whether it was opened (spec/photosMinePage.md) @throws {never} */
//@ pure
export function grantMarkOnOpen(access: GrantAccess): GrantMark {
  return grantCanBeTakenBack(access) ? "GrantOpen" : "GrantTakenBack";
}

/** Story: See which matches have my photos and take one back / Each share shows who has the photo and how far the offer is, and never whether it was opened (spec/photosMinePage.md) @throws {never} */
//@ pure
export function lawTakenBackShareOffersNothing(access: GrantAccess): boolean {
  //@ ensures \result === true
  return (access === "GrantWasTakenBack") === (grantMarkOnOpen(access) === "GrantTakenBack");
}

/** Story: See which matches have my photos and take one back / Each share shows who has the photo and how far the offer is, and never whether it was opened (spec/photosMinePage.md) @throws {never} */
//@ pure
export function lawOpenedLooksLikeReady(wire: GrantWire): boolean {
  //@ ensures \result === true
  return (wire === "WireOpened" || wire === "WireReady") === (grantAccessOf(wire) === "GrantReady");
}

/** Story: See which matches have my photos and take one back / Each share shows who has the photo and how far the offer is, and never whether it was opened (spec/photosMinePage.md) @throws {never} */
//@ pure
export function lawEveryWireStateShowsAShare(wire: GrantWire): boolean {
  //@ ensures \result === true
  return !(grantAccessOf(wire) !== "GrantWasTakenBack") || grantCanBeTakenBack(grantAccessOf(wire));
}

/** Story: See which matches have my photos and take one back / Each share shows who has the photo and how far the offer is, and never whether it was opened (spec/photosMinePage.md) @throws {never} */
//@ pure
export function lawOnlyTakenBackOnTheWireShowsTakenBack(wire: GrantWire): boolean {
  //@ ensures \result === true
  return (grantAccessOf(wire) === "GrantWasTakenBack") === (wire === "WireTakenBack");
}

/** Story: See which matches have my photos and take one back / Each photo shows its image only from its own answer (spec/photosMinePage.md) @throws {never} */
//@ pure
export function photoTileFor(kind: ImageKind): PhotoTile {
  return kind === "ImageShown" ? "TileShown" : "TileMissing";
}

/** Story: See which matches have my photos and take one back / Each photo shows its image only from its own answer (spec/photosMinePage.md) @throws {never} */
//@ pure
export function imageClosesThePage(kind: ImageKind): boolean {
  return kind === "ImageTimedOut" || kind === "ImageUnavailable" || kind === "ImageOtherPhone";
}

/** Story: See which matches have my photos and take one back / Each photo shows its image only from its own answer (spec/photosMinePage.md) @throws {never} */
//@ pure
export function canAnswerImage(page: PhotoHoldingsPage): boolean {
  return page.screen === "HoldingsList";
}

/** Story: See which matches have my photos and take one back / Each photo shows its image only from its own answer (spec/photosMinePage.md) @throws {never} */
//@ pure
export function answerImage(page: PhotoHoldingsPage, imageAnswer: ImageKind): PhotoHoldingsPage {
  //@ ensures (inv(page) && canAnswerImage(page)) ==> alwaysClosedScreensDropTheLink(\result)
  //@ ensures (inv(page) && canAnswerImage(page)) ==> alwaysReadingHoldsTheLink(\result)
  //@ ensures (inv(page) && canAnswerImage(page)) ==> alwaysListHasAPhotoAndTheLink(\result)
  //@ ensures (inv(page) && canAnswerImage(page)) ==> alwaysOnlyTheListHasPhotos(\result)
  //@ ensures (inv(page) && canAnswerImage(page)) ==> alwaysRetryHoldsTheLink(\result)
  //@ ensures (inv(page) && canAnswerImage(page)) ==> alwaysTakeBackOnlyOnTheList(\result)
  //@ ensures (inv(page) && canAnswerImage(page)) ==> alwaysCountsNeverNegative(\result)
  //@ ensures (inv(page) && canAnswerImage(page)) ==> alwaysNoticeOnlyWithTheLink(\result)
  //@ ensures (inv(page) && canAnswerImage(page)) ==> stepReopenOnlyAfterATakeBack(page, "answerImage", \result)
  //@ ensures (inv(page) && canAnswerImage(page)) ==> stepOneTakeBackAtATime(page, "answerImage", \result)
  //@ ensures (inv(page) && canAnswerImage(page)) ==> stepTakenBackOnlyFromTheAnswer(page, "answerImage", \result)
  //@ ensures (inv(page) && canAnswerImage(page)) ==> stepSharesNeverGrow(page, "answerImage", \result)
  //@ ensures (inv(page) && canAnswerImage(page)) ==> stepClosedLinkNeverReopens(page, \result)
  const local_2: PhotoHoldingsPage = { ...page, pending: "HoldingsIdle", notice: "HoldingsNoNotice", linkHeld: false, photos: 0, grants: 0, takenBack: 0 };
  return imageAnswer === "ImageTimedOut" ? ({ ...local_2, screen: "HoldingsTimedOut" } as PhotoHoldingsPage) : (imageAnswer === "ImageUnavailable" ? ({ ...local_2, screen: "HoldingsUnavailable" } as PhotoHoldingsPage) : (imageAnswer === "ImageOtherPhone" ? ({ ...local_2, screen: "HoldingsOtherPhone" } as PhotoHoldingsPage) : page));
}

/** Story: See which matches have my photos and take one back / Each photo shows its image only from its own answer (spec/photosMinePage.md) @throws {never} */
//@ pure
export function lawOnlyAnImageShowsATile(kind: ImageKind): boolean {
  //@ ensures \result === true
  return (photoTileFor(kind) === "TileShown") === (kind === "ImageShown");
}

/** Story: See which matches have my photos and take one back / Each photo shows its image only from its own answer (spec/photosMinePage.md) @throws {never} */
//@ pure
export function lawAMissingImageKeepsThePage(page: PhotoHoldingsPage, imageAnswer: ImageKind): boolean {
  //@ ensures \result === true
  return !(!imageClosesThePage(imageAnswer)) || equal_photosMinePage(answerImage(page, imageAnswer), page);
}

/** Story: See which matches have my photos and take one back / The person takes back one share at a time, and only the server's answer marks it taken back (spec/photosMinePage.md) @throws {never} */
//@ pure
export function grantMarkAfter(kind: TakeBackKind): GrantMark {
  return kind === "TakeBackDone" ? "GrantTakenBack" : (kind === "TakeBackNothingOpen" ? "GrantClosed" : "GrantOpen");
}

/** Story: See which matches have my photos and take one back / The person takes back one share at a time, and only the server's answer marks it taken back (spec/photosMinePage.md) @throws {never} */
//@ pure
export function grantOffersTakeBack(page: PhotoHoldingsPage, mark: GrantMark): boolean {
  return page.screen === "HoldingsList" && page.pending === "HoldingsIdle" && page.linkHeld && page.grants >= 1 && mark === "GrantOpen";
}

/** Story: See which matches have my photos and take one back / The person takes back one share at a time, and only the server's answer marks it taken back (spec/photosMinePage.md) @throws {never} */
//@ pure
export function canTakeBack(page: PhotoHoldingsPage): boolean {
  return page.screen === "HoldingsList" && page.pending === "HoldingsIdle" && page.linkHeld && page.grants >= 1;
}

/** Story: See which matches have my photos and take one back / The person takes back one share at a time, and only the server's answer marks it taken back (spec/photosMinePage.md) @throws {never} */
//@ pure
export function takeBack(page: PhotoHoldingsPage): PhotoHoldingsPage {
  //@ ensures (inv(page) && canTakeBack(page)) ==> alwaysClosedScreensDropTheLink(\result)
  //@ ensures (inv(page) && canTakeBack(page)) ==> alwaysReadingHoldsTheLink(\result)
  //@ ensures (inv(page) && canTakeBack(page)) ==> alwaysListHasAPhotoAndTheLink(\result)
  //@ ensures (inv(page) && canTakeBack(page)) ==> alwaysOnlyTheListHasPhotos(\result)
  //@ ensures (inv(page) && canTakeBack(page)) ==> alwaysRetryHoldsTheLink(\result)
  //@ ensures (inv(page) && canTakeBack(page)) ==> alwaysTakeBackOnlyOnTheList(\result)
  //@ ensures (inv(page) && canTakeBack(page)) ==> alwaysCountsNeverNegative(\result)
  //@ ensures (inv(page) && canTakeBack(page)) ==> alwaysNoticeOnlyWithTheLink(\result)
  //@ ensures (inv(page) && canTakeBack(page)) ==> stepReopenOnlyAfterATakeBack(page, "takeBack", \result)
  //@ ensures (inv(page) && canTakeBack(page)) ==> stepOneTakeBackAtATime(page, "takeBack", \result)
  //@ ensures (inv(page) && canTakeBack(page)) ==> stepTakenBackOnlyFromTheAnswer(page, "takeBack", \result)
  //@ ensures (inv(page) && canTakeBack(page)) ==> stepSharesNeverGrow(page, "takeBack", \result)
  //@ ensures (inv(page) && canTakeBack(page)) ==> stepClosedLinkNeverReopens(page, \result)
  return { ...page, pending: "HoldingsTakingBack", notice: "HoldingsNoNotice" };
}

/** Story: See which matches have my photos and take one back / The person takes back one share at a time, and only the server's answer marks it taken back (spec/photosMinePage.md) @throws {never} */
//@ pure
export function canAnswerTakeBack(page: PhotoHoldingsPage): boolean {
  return page.pending === "HoldingsTakingBack";
}

/** Story: See which matches have my photos and take one back / The person takes back one share at a time, and only the server's answer marks it taken back (spec/photosMinePage.md) @throws {never} */
//@ pure
export function answerTakeBack(page: PhotoHoldingsPage, takeBackAnswer: TakeBackKind): PhotoHoldingsPage {
  //@ ensures (inv(page) && canAnswerTakeBack(page)) ==> alwaysClosedScreensDropTheLink(\result)
  //@ ensures (inv(page) && canAnswerTakeBack(page)) ==> alwaysReadingHoldsTheLink(\result)
  //@ ensures (inv(page) && canAnswerTakeBack(page)) ==> alwaysListHasAPhotoAndTheLink(\result)
  //@ ensures (inv(page) && canAnswerTakeBack(page)) ==> alwaysOnlyTheListHasPhotos(\result)
  //@ ensures (inv(page) && canAnswerTakeBack(page)) ==> alwaysRetryHoldsTheLink(\result)
  //@ ensures (inv(page) && canAnswerTakeBack(page)) ==> alwaysTakeBackOnlyOnTheList(\result)
  //@ ensures (inv(page) && canAnswerTakeBack(page)) ==> alwaysCountsNeverNegative(\result)
  //@ ensures (inv(page) && canAnswerTakeBack(page)) ==> alwaysNoticeOnlyWithTheLink(\result)
  //@ ensures (inv(page) && canAnswerTakeBack(page)) ==> stepReopenOnlyAfterATakeBack(page, "answerTakeBack", \result)
  //@ ensures (inv(page) && canAnswerTakeBack(page)) ==> stepOneTakeBackAtATime(page, "answerTakeBack", \result)
  //@ ensures (inv(page) && canAnswerTakeBack(page)) ==> stepTakenBackOnlyFromTheAnswer(page, "answerTakeBack", \result)
  //@ ensures (inv(page) && canAnswerTakeBack(page)) ==> stepSharesNeverGrow(page, "answerTakeBack", \result)
  //@ ensures (inv(page) && canAnswerTakeBack(page)) ==> stepClosedLinkNeverReopens(page, \result)
  const local_3: PhotoHoldingsPage = { ...page, pending: "HoldingsIdle", notice: "HoldingsNoNotice" };
  const local_4: PhotoHoldingsPage = { ...local_3, linkHeld: false, photos: 0, grants: 0, takenBack: 0 };
  const local_5 = page.grants >= 1 ? exact_photosMinePage(page.grants - 1) : 0;
  return takeBackAnswer === "TakeBackDone" ? ({ ...local_3, grants: local_5, takenBack: exact_photosMinePage(page.takenBack + 1) } as PhotoHoldingsPage) : (takeBackAnswer === "TakeBackNothingOpen" ? ({ ...local_3, grants: local_5 } as PhotoHoldingsPage) : (takeBackAnswer === "TakeBackTimedOut" ? ({ ...local_4, screen: "HoldingsTimedOut" } as PhotoHoldingsPage) : (takeBackAnswer === "TakeBackUnavailable" ? ({ ...local_4, screen: "HoldingsUnavailable" } as PhotoHoldingsPage) : (takeBackAnswer === "TakeBackOtherPhone" ? ({ ...local_4, screen: "HoldingsOtherPhone" } as PhotoHoldingsPage) : (takeBackAnswer === "TakeBackUnreachable" ? ({ ...local_3, notice: "HoldingsUnreachable" } as PhotoHoldingsPage) : ({ ...local_3, notice: "HoldingsFailed" } as PhotoHoldingsPage))))));
}

/** Story: See which matches have my photos and take one back / The person takes back one share at a time, and only the server's answer marks it taken back (spec/photosMinePage.md) @throws {never} */
//@ pure
export function canReopenAfterTakeBack(page: PhotoHoldingsPage): boolean {
  return page.screen === "HoldingsList" && page.pending === "HoldingsIdle" && page.linkHeld && page.takenBack >= 1;
}

/** Story: See which matches have my photos and take one back / The person takes back one share at a time, and only the server's answer marks it taken back (spec/photosMinePage.md) @throws {never} */
//@ pure
export function reopenAfterTakeBack(page: PhotoHoldingsPage): PhotoHoldingsPage {
  //@ ensures (inv(page) && canReopenAfterTakeBack(page)) ==> alwaysClosedScreensDropTheLink(\result)
  //@ ensures (inv(page) && canReopenAfterTakeBack(page)) ==> alwaysReadingHoldsTheLink(\result)
  //@ ensures (inv(page) && canReopenAfterTakeBack(page)) ==> alwaysListHasAPhotoAndTheLink(\result)
  //@ ensures (inv(page) && canReopenAfterTakeBack(page)) ==> alwaysOnlyTheListHasPhotos(\result)
  //@ ensures (inv(page) && canReopenAfterTakeBack(page)) ==> alwaysRetryHoldsTheLink(\result)
  //@ ensures (inv(page) && canReopenAfterTakeBack(page)) ==> alwaysTakeBackOnlyOnTheList(\result)
  //@ ensures (inv(page) && canReopenAfterTakeBack(page)) ==> alwaysCountsNeverNegative(\result)
  //@ ensures (inv(page) && canReopenAfterTakeBack(page)) ==> alwaysNoticeOnlyWithTheLink(\result)
  //@ ensures (inv(page) && canReopenAfterTakeBack(page)) ==> stepReopenOnlyAfterATakeBack(page, "reopenAfterTakeBack", \result)
  //@ ensures (inv(page) && canReopenAfterTakeBack(page)) ==> stepOneTakeBackAtATime(page, "reopenAfterTakeBack", \result)
  //@ ensures (inv(page) && canReopenAfterTakeBack(page)) ==> stepTakenBackOnlyFromTheAnswer(page, "reopenAfterTakeBack", \result)
  //@ ensures (inv(page) && canReopenAfterTakeBack(page)) ==> stepSharesNeverGrow(page, "reopenAfterTakeBack", \result)
  //@ ensures (inv(page) && canReopenAfterTakeBack(page)) ==> stepClosedLinkNeverReopens(page, \result)
  return { ...page, screen: "HoldingsOpening", pending: "HoldingsReading", notice: "HoldingsNoNotice", photos: 0, grants: 0, takenBack: 0 };
}

/** Story: See which matches have my photos and take one back / The person takes back one share at a time, and only the server's answer marks it taken back (spec/photosMinePage.md) @throws {never} */
//@ pure
export function stepReopenOnlyAfterATakeBack(before: PhotoHoldingsPage, via: string, after: PhotoHoldingsPage): boolean {
  return !(before.screen === "HoldingsList" && after.screen === "HoldingsOpening") || (via === "reopenAfterTakeBack" && before.takenBack >= 1);
}

/** Story: See which matches have my photos and take one back / The person takes back one share at a time, and only the server's answer marks it taken back (spec/photosMinePage.md) @throws {never} */
//@ pure
export function lawOnlyTheServerMarksTakenBack(kind: TakeBackKind): boolean {
  //@ ensures \result === true
  return (grantMarkAfter(kind) === "GrantTakenBack") === (kind === "TakeBackDone");
}

/** Story: See which matches have my photos and take one back / The person takes back one share at a time, and only the server's answer marks it taken back (spec/photosMinePage.md) @throws {never} */
//@ pure
export function lawAFailedTakeBackOffersItAgain(kind: TakeBackKind): boolean {
  //@ ensures \result === true
  return !(kind === "TakeBackUnreachable" || kind === "TakeBackFailed") || grantMarkAfter(kind) === "GrantOpen";
}

/** Story: See which matches have my photos and take one back / The person takes back one share at a time, and only the server's answer marks it taken back (spec/photosMinePage.md) @throws {never} */
//@ pure
export function lawNoTakeBackWhileOneRuns(page: PhotoHoldingsPage, mark: GrantMark): boolean {
  //@ ensures \result === true
  return !(page.pending === "HoldingsTakingBack") || !grantOffersTakeBack(page, mark);
}

/** Story: See which matches have my photos and take one back / The person takes back one share at a time, and only the server's answer marks it taken back (spec/photosMinePage.md) @throws {never} */
//@ pure
export function lawATakeBackNeedsAShare(page: PhotoHoldingsPage): boolean {
  //@ ensures \result === true
  return !canTakeBack(page) || page.grants >= 1;
}

/** Story: See which matches have my photos and take one back / The person takes back one share at a time, and only the server's answer marks it taken back (spec/photosMinePage.md) @throws {never} */
//@ pure
export function alwaysTakeBackOnlyOnTheList(page: PhotoHoldingsPage): boolean {
  return !(page.pending === "HoldingsTakingBack") || (page.screen === "HoldingsList" && page.linkHeld && page.grants >= 1);
}

/** Story: See which matches have my photos and take one back / The person takes back one share at a time, and only the server's answer marks it taken back (spec/photosMinePage.md) @throws {never} */
//@ pure
export function alwaysCountsNeverNegative(page: PhotoHoldingsPage): boolean {
  return page.photos >= 0 && page.grants >= 0 && page.takenBack >= 0;
}

/** Story: See which matches have my photos and take one back / The person takes back one share at a time, and only the server's answer marks it taken back (spec/photosMinePage.md) @throws {never} */
//@ pure
export function alwaysNoticeOnlyWithTheLink(page: PhotoHoldingsPage): boolean {
  return !(page.notice !== "HoldingsNoNotice") || (page.linkHeld && (page.screen === "HoldingsList" || page.screen === "HoldingsOpenFailed"));
}

/** Story: See which matches have my photos and take one back / The person takes back one share at a time, and only the server's answer marks it taken back (spec/photosMinePage.md) @throws {never} */
//@ pure
export function stepOneTakeBackAtATime(before: PhotoHoldingsPage, via: string, after: PhotoHoldingsPage): boolean {
  return !(after.pending === "HoldingsTakingBack" && before.pending !== "HoldingsTakingBack") || (via === "takeBack" && before.pending === "HoldingsIdle");
}

/** Story: See which matches have my photos and take one back / The person takes back one share at a time, and only the server's answer marks it taken back (spec/photosMinePage.md) @throws {never} */
//@ pure
export function stepTakenBackOnlyFromTheAnswer(before: PhotoHoldingsPage, via: string, after: PhotoHoldingsPage): boolean {
  return !(after.takenBack > before.takenBack) || (via === "answerTakeBack" && before.pending === "HoldingsTakingBack" && after.takenBack === exact_photosMinePage(before.takenBack + 1));
}

/** Story: See which matches have my photos and take one back / The person takes back one share at a time, and only the server's answer marks it taken back (spec/photosMinePage.md) @throws {never} */
//@ pure
export function stepSharesNeverGrow(before: PhotoHoldingsPage, via: string, after: PhotoHoldingsPage): boolean {
  return !(before.screen === "HoldingsList" && after.screen === "HoldingsList") || after.grants <= before.grants;
}

/** Story: A timed-out or moved link shows nothing / A closed link never opens again on the page (spec/photosMinePage.md) @throws {never} */
//@ pure
export function holdingsActionOffered(page: PhotoHoldingsPage): boolean {
  return canTakeBack(page) || canRetryOpen(page);
}

/** Story: A timed-out or moved link shows nothing / A closed link never opens again on the page (spec/photosMinePage.md) @throws {never} */
//@ pure
export function stepClosedLinkNeverReopens(before: PhotoHoldingsPage, after: PhotoHoldingsPage): boolean {
  return !holdingsClosed(before.screen) || equal_photosMinePage(after, before);
}

/** Story: A timed-out or moved link shows nothing / A closed link never opens again on the page (spec/photosMinePage.md) @throws {never} */
//@ pure
export function lawClosedScreensOfferNothing(page: PhotoHoldingsPage): boolean {
  //@ ensures \result === true
  return !holdingsClosed(page.screen) || !holdingsActionOffered(page);
}

/** Story: Reach every outcome / A person can see the list, the empty list, each closed link and each retry, and take back a share or fail to (spec/photosMinePage.md) @throws {never} */
//@ pure
export function sometimesList(page: PhotoHoldingsPage): boolean {
  return page.screen === "HoldingsList" && page.grants >= 1;
}

/** Story: Reach every outcome / A person can see the list, the empty list, each closed link and each retry, and take back a share or fail to (spec/photosMinePage.md) @throws {never} */
//@ pure
export function sometimesListNobodyHasThem(page: PhotoHoldingsPage): boolean {
  return page.screen === "HoldingsList" && page.grants === 0 && page.takenBack === 0;
}

/** Story: Reach every outcome / A person can see the list, the empty list, each closed link and each retry, and take back a share or fail to (spec/photosMinePage.md) @throws {never} */
//@ pure
export function sometimesEmpty(page: PhotoHoldingsPage): boolean {
  return page.screen === "HoldingsEmpty";
}

/** Story: Reach every outcome / A person can see the list, the empty list, each closed link and each retry, and take back a share or fail to (spec/photosMinePage.md) @throws {never} */
//@ pure
export function sometimesTimedOut(page: PhotoHoldingsPage): boolean {
  return page.screen === "HoldingsTimedOut";
}

/** Story: Reach every outcome / A person can see the list, the empty list, each closed link and each retry, and take back a share or fail to (spec/photosMinePage.md) @throws {never} */
//@ pure
export function sometimesUnavailable(page: PhotoHoldingsPage): boolean {
  return page.screen === "HoldingsUnavailable";
}

/** Story: Reach every outcome / A person can see the list, the empty list, each closed link and each retry, and take back a share or fail to (spec/photosMinePage.md) @throws {never} */
//@ pure
export function sometimesOtherPhone(page: PhotoHoldingsPage): boolean {
  return page.screen === "HoldingsOtherPhone";
}

/** Story: Reach every outcome / A person can see the list, the empty list, each closed link and each retry, and take back a share or fail to (spec/photosMinePage.md) @throws {never} */
//@ pure
export function sometimesOpenUnreachable(page: PhotoHoldingsPage): boolean {
  return page.screen === "HoldingsOpenFailed" && page.notice === "HoldingsUnreachable";
}

/** Story: Reach every outcome / A person can see the list, the empty list, each closed link and each retry, and take back a share or fail to (spec/photosMinePage.md) @throws {never} */
//@ pure
export function sometimesOpenFailed(page: PhotoHoldingsPage): boolean {
  return page.screen === "HoldingsOpenFailed" && page.notice === "HoldingsFailed";
}

/** Story: Reach every outcome / A person can see the list, the empty list, each closed link and each retry, and take back a share or fail to (spec/photosMinePage.md) @throws {never} */
//@ pure
export function sometimesTakingBack(page: PhotoHoldingsPage): boolean {
  return page.pending === "HoldingsTakingBack";
}

/** Story: Reach every outcome / A person can see the list, the empty list, each closed link and each retry, and take back a share or fail to (spec/photosMinePage.md) @throws {never} */
//@ pure
export function sometimesTakenBack(page: PhotoHoldingsPage): boolean {
  return page.screen === "HoldingsList" && page.takenBack >= 1 && page.grants >= 1;
}

/** Story: Reach every outcome / A person can see the list, the empty list, each closed link and each retry, and take back a share or fail to (spec/photosMinePage.md) @throws {never} */
//@ pure
export function sometimesAllTakenBack(page: PhotoHoldingsPage): boolean {
  return page.screen === "HoldingsList" && page.takenBack >= 1 && page.grants === 0;
}

/** Story: Reach every outcome / A person can see the list, the empty list, each closed link and each retry, and take back a share or fail to (spec/photosMinePage.md) @throws {never} */
//@ pure
export function sometimesTakeBackUnreachable(page: PhotoHoldingsPage): boolean {
  return page.screen === "HoldingsList" && page.notice === "HoldingsUnreachable";
}

/** Story: Reach every outcome / A person can see the list, the empty list, each closed link and each retry, and take back a share or fail to (spec/photosMinePage.md) @throws {never} */
//@ pure
export function sometimesTakeBackFailed(page: PhotoHoldingsPage): boolean {
  return page.screen === "HoldingsList" && page.notice === "HoldingsFailed" && canTakeBack(page);
}

function adapter_field_photosMinePage(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: PhotoHoldingsPage, event: Event): boolean {
  if (event.type === "openHoldingsPage") return canOpenHoldingsPage(current);
  if (event.type === "answerOpen") return canAnswerOpen(current);
  if (event.type === "retryOpen") return canRetryOpen(current);
  if (event.type === "answerImage") return canAnswerImage(current);
  if (event.type === "takeBack") return canTakeBack(current);
  if (event.type === "answerTakeBack") return canAnswerTakeBack(current);
  if (event.type === "reopenAfterTakeBack") return canReopenAfterTakeBack(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: PhotoHoldingsPage, event: Event): PhotoHoldingsPage {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "openHoldingsPage") return canOpenHoldingsPage(current) ? openHoldingsPage(current, event.tokenWellFormed) : current;
  if (event.type === "answerOpen") return canAnswerOpen(current) ? answerOpen(current, event.opened) : current;
  if (event.type === "retryOpen") return canRetryOpen(current) ? retryOpen(current) : current;
  if (event.type === "answerImage") return canAnswerImage(current) ? answerImage(current, event.imageAnswer) : current;
  if (event.type === "takeBack") return canTakeBack(current) ? takeBack(current) : current;
  if (event.type === "answerTakeBack") return canAnswerTakeBack(current) ? answerTakeBack(current, event.takeBackAnswer) : current;
  if (event.type === "reopenAfterTakeBack") return canReopenAfterTakeBack(current) ? reopenAfterTakeBack(current) : current;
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
    const parse_OpenAnswer = (v: unknown): OpenAnswer | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const f0_r0 = Object.hasOwn(o0, "kind") ? o0["kind"] : undefined; const f0_v0 = (f0_r0 === "OpenListed" || f0_r0 === "OpenUnavailable" || f0_r0 === "OpenTimedOut" || f0_r0 === "OpenOtherPhone" || f0_r0 === "OpenUnreachable" || f0_r0 === "OpenFailed") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "photos") ? o0["photos"] : undefined; const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "grants") ? o0["grants"] : undefined; const f0_v2 = typeof f0_r2 === "number" && Number.isSafeInteger(f0_r2) ? f0_r2 + 0 : undefined; if (f0_v2 === undefined) return undefined; return { kind: f0_v0, photos: f0_v1, grants: f0_v2 }; };
    if (type === "openHoldingsPage") { const r0 = Object.hasOwn(raw, "tokenWellFormed") ? raw["tokenWellFormed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "openHoldingsPage", tokenWellFormed: p0 }; }
    if (type === "answerOpen") { const r0 = Object.hasOwn(raw, "opened") ? raw["opened"] : undefined; const p0 = parse_OpenAnswer(r0); if (p0 === undefined) return undefined; return { type: "answerOpen", opened: p0 }; }
    if (type === "retryOpen") return { type: "retryOpen" };
    if (type === "answerImage") { const r0 = Object.hasOwn(raw, "imageAnswer") ? raw["imageAnswer"] : undefined; const p0 = (r0 === "ImageShown" || r0 === "ImageMissing" || r0 === "ImageTimedOut" || r0 === "ImageUnavailable" || r0 === "ImageOtherPhone") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "answerImage", imageAnswer: p0 }; }
    if (type === "takeBack") return { type: "takeBack" };
    if (type === "answerTakeBack") { const r0 = Object.hasOwn(raw, "takeBackAnswer") ? raw["takeBackAnswer"] : undefined; const p0 = (r0 === "TakeBackDone" || r0 === "TakeBackNothingOpen" || r0 === "TakeBackTimedOut" || r0 === "TakeBackUnavailable" || r0 === "TakeBackOtherPhone" || r0 === "TakeBackUnreachable" || r0 === "TakeBackFailed") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "answerTakeBack", takeBackAnswer: p0 }; }
    if (type === "reopenAfterTakeBack") return { type: "reopenAfterTakeBack" };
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
export function parseState(x: unknown): PhotoHoldingsPage | undefined {
  try {
    const parse_PhotoHoldingsPage = (v: unknown): PhotoHoldingsPage | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 7) return undefined; const f0_r0 = adapter_field_photosMinePage(o0, "screen"); const f0_v0 = (f0_r0 === "HoldingsOpening" || f0_r0 === "HoldingsList" || f0_r0 === "HoldingsEmpty" || f0_r0 === "HoldingsTimedOut" || f0_r0 === "HoldingsUnavailable" || f0_r0 === "HoldingsOtherPhone" || f0_r0 === "HoldingsOpenFailed") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_photosMinePage(o0, "pending"); const f0_v1 = (f0_r1 === "HoldingsIdle" || f0_r1 === "HoldingsReading" || f0_r1 === "HoldingsTakingBack") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_photosMinePage(o0, "notice"); const f0_v2 = (f0_r2 === "HoldingsNoNotice" || f0_r2 === "HoldingsUnreachable" || f0_r2 === "HoldingsFailed") ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_photosMinePage(o0, "linkHeld"); const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_photosMinePage(o0, "photos"); const f0_v4 = typeof f0_r4 === "number" && Number.isSafeInteger(f0_r4) ? f0_r4 + 0 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_photosMinePage(o0, "grants"); const f0_v5 = typeof f0_r5 === "number" && Number.isSafeInteger(f0_r5) ? f0_r5 + 0 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = adapter_field_photosMinePage(o0, "takenBack"); const f0_v6 = typeof f0_r6 === "number" && Number.isSafeInteger(f0_r6) ? f0_r6 + 0 : undefined; if (f0_v6 === undefined) return undefined; return { screen: f0_v0, pending: f0_v1, notice: f0_v2, linkHeld: f0_v3, photos: f0_v4, grants: f0_v5, takenBack: f0_v6 }; };
    const parsed: PhotoHoldingsPage | undefined = parse_PhotoHoldingsPage(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): PhotoHoldingsPage {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_photosMinePage(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}

/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set). @throws {never} */
export function equal_photosMinePage(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equal_photosMinePage(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => Object.hasOwn(b, k) && equal_photosMinePage((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
