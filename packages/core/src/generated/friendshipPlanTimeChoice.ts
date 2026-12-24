// GENERATED from spec/friendshipPlanTimeChoice.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Choose a time privately with my activity partner / Review fixes the available windows (spec/friendshipPlanTimeChoice.md) */
export interface FriendshipPlanWindow { start: number; end: number }
/** Story: Choose a time privately with my activity partner / Review fixes the available windows (spec/friendshipPlanTimeChoice.md) */
export interface FriendshipPlanWindowCheck { valid: boolean; previousStart: number }
/** Story: Choose a time privately with my activity partner / Only explicit picks from the delivered invitation count (spec/friendshipPlanTimeChoice.md) */
export type FriendshipPlanTimeReply = "AcceptTimeChoices" | "DeclineTimeChoices" | "ClarifyTimeChoices";

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/friendshipPlanTimeChoice.md","transitions":{},"guards":{},"schemas":{"FriendshipPlanWindow":"Story: Choose a time privately with my activity partner / Review fixes the available windows","FriendshipPlanWindowCheck":"Story: Choose a time privately with my activity partner / Review fixes the available windows","FriendshipPlanTimeReply":"Story: Choose a time privately with my activity partner / Only explicit picks from the delivered invitation count"}};

/** Story: Choose a time privately with my activity partner / Review fixes the available windows (spec/friendshipPlanTimeChoice.md) */
export const noFriendshipPlanWindow: FriendshipPlanWindow = { start: -1, end: -1 };
/** Story: Choose a time privately with my activity partner / Review fixes the available windows (spec/friendshipPlanTimeChoice.md) */
export const earlyPlanWindow: FriendshipPlanWindow = { start: 10, end: 12 };
/** Story: Choose a time privately with my activity partner / Review fixes the available windows (spec/friendshipPlanTimeChoice.md) */
export const latePlanWindow: FriendshipPlanWindow = { start: 20, end: 22 };
/** Story: Choose a time privately with my activity partner / Review fixes the available windows (spec/friendshipPlanTimeChoice.md) */
export const lastPlanWindow: FriendshipPlanWindow = { start: 30, end: 31 };
/** Story: Choose a time privately with my activity partner / Review fixes the available windows (spec/friendshipPlanTimeChoice.md) */
export const differentPlanWindow: FriendshipPlanWindow = { start: 10, end: 13 };
/** Story: Choose a time privately with my activity partner / Only explicit picks from the delivered invitation count (spec/friendshipPlanTimeChoice.md) */
export const friendPlanProbeDeliveryPrefix: string = "friendship-plan-probe:";

/** Story: Choose a time privately with my activity partner / Review fixes the available windows (spec/friendshipPlanTimeChoice.md) @throws {never} */
//@ pure
export function friendPlanWindowOrder(reviewed: FriendshipPlanWindow[]): FriendshipPlanWindowCheck {
  return reviewed.reduce((data: FriendshipPlanWindowCheck, window: FriendshipPlanWindow) => ({ valid: data.valid && data.previousStart < window.start && window.start < window.end, previousStart: window.start } as FriendshipPlanWindowCheck), ({ valid: true, previousStart: -1 } as FriendshipPlanWindowCheck));
}

/** Story: Choose a time privately with my activity partner / Review fixes the available windows (spec/friendshipPlanTimeChoice.md) @throws {never} */
//@ pure
export function friendPlanReviewedWindowsValid(reviewed: FriendshipPlanWindow[]): boolean {
  return reviewed.length >= 2 && reviewed.length <= 3 && friendPlanWindowOrder(reviewed).valid;
}

/** Story: Choose a time privately with my activity partner / Review fixes the available windows (spec/friendshipPlanTimeChoice.md) @throws {never} */
//@ pure
export function friendPlanHasWindow(windows: FriendshipPlanWindow[], startAt: number, endAt: number): boolean {
  return windows.some((window: FriendshipPlanWindow) => window.start === startAt && window.end === endAt);
}

/** Story: Choose a time privately with my activity partner / Only explicit picks from the delivered invitation count (spec/friendshipPlanTimeChoice.md) @throws {never} */
//@ pure
export function friendPlanOfferSlotAllowed(reviewedSlot: boolean, firstOffer: boolean, firstPicked: boolean, viable: boolean): boolean {
  return reviewedSlot && (firstOffer || firstPicked) && viable;
}

/** Story: Choose a time privately with my activity partner / Only explicit picks from the delivered invitation count (spec/friendshipPlanTimeChoice.md) @throws {never} */
//@ pure
export function lawSecondFriendOfferNeedsTheFirstPick(reviewedSlot: boolean, viable: boolean): boolean {
  //@ ensures \result === true
  return !friendPlanOfferSlotAllowed(reviewedSlot, false, false, viable);
}

/** Story: Choose a time privately with my activity partner / Only explicit picks from the delivered invitation count (spec/friendshipPlanTimeChoice.md) @throws {never} */
//@ pure
export function friendPlanReplyChoice(affirmative: boolean, negative: boolean, explicitPick: boolean, counter: boolean, pickedCount: number, singleOfferedSlot: boolean): FriendshipPlanTimeReply {
  return counter ? "ClarifyTimeChoices" : (affirmative && !negative && ((explicitPick && pickedCount > 0) || (singleOfferedSlot && pickedCount === 1)) ? "AcceptTimeChoices" : (negative && !affirmative ? "DeclineTimeChoices" : "ClarifyTimeChoices"));
}

/** Story: Choose a time privately with my activity partner / Only explicit picks from the delivered invitation count (spec/friendshipPlanTimeChoice.md) @throws {never} */
//@ pure
export function lawMultiOptionBareYesCannotPick(pickedCount: number): boolean {
  //@ ensures \result === true
  return friendPlanReplyChoice(true, false, false, false, pickedCount, false) === "ClarifyTimeChoices";
}

/** Story: Choose a time privately with my activity partner / Only explicit picks from the delivered invitation count (spec/friendshipPlanTimeChoice.md) @throws {never} */
//@ pure
export function lawSingleOptionBareYesAccepts(explicitPick: boolean): boolean {
  //@ ensures \result === true
  return friendPlanReplyChoice(true, false, explicitPick, false, 1, true) === "AcceptTimeChoices";
}

/** Story: Choose a time privately with my activity partner / Book the earliest current window both chose (spec/friendshipPlanTimeChoice.md) @throws {never} */
//@ pure
export function friendPlanEarliestCommon(reviewed: FriendshipPlanWindow[], firstPicks: FriendshipPlanWindow[], secondPicks: FriendshipPlanWindow[], viableWindows: FriendshipPlanWindow[]): FriendshipPlanWindow {
  return secondPicks.length === 0 || !friendPlanReviewedWindowsValid(reviewed) ? noFriendshipPlanWindow : reviewed.reduce((earliest: FriendshipPlanWindow, window: FriendshipPlanWindow) => earliest.start < 0 && friendPlanHasWindow(firstPicks, window.start, window.end) && friendPlanHasWindow(secondPicks, window.start, window.end) && friendPlanHasWindow(viableWindows, window.start, window.end) ? window : earliest, noFriendshipPlanWindow);
}

/** Story: Choose a time privately with my activity partner / Book the earliest current window both chose (spec/friendshipPlanTimeChoice.md) @throws {never} */
//@ pure
export function lawFriendPlanCannotBookWithoutSecondPick(reviewed: FriendshipPlanWindow[], firstPicks: FriendshipPlanWindow[], viableWindows: FriendshipPlanWindow[]): boolean {
  //@ ensures \result === true
  return friendPlanEarliestCommon(reviewed, firstPicks, ([] as FriendshipPlanWindow[]), viableWindows).start < 0;
}
