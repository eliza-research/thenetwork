// GENERATED from spec/staffReview.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { reviewLate as reviewDeadline_reviewLate, lawReviewDeadlineIsExclusive as reviewDeadline_lawReviewDeadlineIsExclusive, reviewRevisionCurrent as reviewDeadline_reviewRevisionCurrent, lawSeenReviewRevisionIsCurrent as reviewDeadline_lawSeenReviewRevisionIsCurrent, lawRerolledReviewIsStale as reviewDeadline_lawRerolledReviewIsStale } from "./reviewDeadline.ts";

/** Story: Review the opportunity I selected / A changed card or revision starts a fresh draft (spec/staffReview.md) */
export type ReviewMode = "IdleReview" | "RejectReview" | "EditReview" | "RerollReview";
/** Story: Review the opportunity I selected / A changed card or revision starts a fresh draft (spec/staffReview.md) */
export interface ReviewCtl { cardKey: string; revision: number; mode: ReviewMode; noteNeeded: boolean }

/** One variant per transition in the spec. */
export type Event =
  | { type: "bindCard"; cardKey: string }
  | { type: "changeReviewMode"; requestedMode: ReviewMode; togglePanel: boolean }
  | { type: "requireReviewNote" }
  | { type: "settleReview"; cardKey: string; revision: number };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/staffReview.md","transitions":{"bindCard":"Story: Review the opportunity I selected / A changed card or revision starts a fresh draft","changeReviewMode":"Story: Review the opportunity I selected / A mode change applies only to a bound card","requireReviewNote":"Story: Review the opportunity I selected / A mode change applies only to a bound card","settleReview":"Story: Review the opportunity I selected / An old response cannot clear or move a newer selection"},"guards":{"bindCard":"Story: Review the opportunity I selected / A changed card or revision starts a fresh draft","changeReviewMode":"Story: Review the opportunity I selected / A mode change applies only to a bound card","requireReviewNote":"Story: Review the opportunity I selected / A mode change applies only to a bound card","settleReview":"Story: Review the opportunity I selected / An old response cannot clear or move a newer selection"},"schemas":{"ReviewMode":"Story: Review the opportunity I selected / A changed card or revision starts a fresh draft","ReviewCtl":"Story: Review the opportunity I selected / A changed card or revision starts a fresh draft"}};

/** Story: Review the opportunity I selected / A changed card or revision starts a fresh draft (spec/staffReview.md) */
export const initial: ReviewCtl = { cardKey: "", revision: 0, mode: "IdleReview", noteNeeded: false };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: ReviewCtl): boolean {
  return alwaysRequiredNoteBelongsToRejection(current);
}

/** Story: Review the opportunity I selected / The visible card follows focus and queue order (spec/staffReview.md) @throws {never} */
//@ pure
export function selectedReviewCard(pendingCards: string[], focusedCard: string, heldCard: string): string {
  return pendingCards.includes(focusedCard) ? focusedCard : (pendingCards.includes(heldCard) ? heldCard : (pendingCards.length > 0 ? nth_staffReview(pendingCards, 0) : ""));
}

/** Story: Review the opportunity I selected / A changed card or revision starts a fresh draft (spec/staffReview.md) @throws {never} */
//@ pure
export function canBindCard(ctl: ReviewCtl, cardKey: string): boolean {
  return cardKey !== ctl.cardKey;
}

/** Story: Review the opportunity I selected / A changed card or revision starts a fresh draft (spec/staffReview.md) @throws {never} */
//@ pure
export function bindCard(ctl: ReviewCtl, cardKey: string): ReviewCtl {
  //@ ensures (inv(ctl) && canBindCard(ctl, cardKey)) ==> alwaysRequiredNoteBelongsToRejection(\result)
  //@ ensures (inv(ctl) && canBindCard(ctl, cardKey)) ==> stepRevisionNeverFalls(ctl, \result)
  return { cardKey: cardKey, revision: exact_staffReview(ctl.revision + 1), mode: "IdleReview", noteNeeded: false };
}

/** Story: Review the opportunity I selected / A mode change applies only to a bound card (spec/staffReview.md) @throws {never} */
//@ pure
export function canChangeReviewMode(ctl: ReviewCtl): boolean {
  return ctl.cardKey !== "";
}

/** Story: Review the opportunity I selected / A mode change applies only to a bound card (spec/staffReview.md) @throws {never} */
//@ pure
export function changeReviewMode(ctl: ReviewCtl, requestedMode: ReviewMode, togglePanel: boolean): ReviewCtl {
  //@ ensures (inv(ctl) && canChangeReviewMode(ctl)) ==> alwaysRequiredNoteBelongsToRejection(\result)
  //@ ensures (inv(ctl) && canChangeReviewMode(ctl)) ==> stepRevisionNeverFalls(ctl, \result)
  return { ...ctl, mode: togglePanel && requestedMode === ctl.mode ? "IdleReview" : requestedMode, noteNeeded: false };
}

/** Story: Review the opportunity I selected / A mode change applies only to a bound card (spec/staffReview.md) @throws {never} */
//@ pure
export function canRequireReviewNote(ctl: ReviewCtl): boolean {
  return ctl.cardKey !== "" && ctl.mode === "RejectReview";
}

/** Story: Review the opportunity I selected / A mode change applies only to a bound card (spec/staffReview.md) @throws {never} */
//@ pure
export function requireReviewNote(ctl: ReviewCtl): ReviewCtl {
  //@ ensures (inv(ctl) && canRequireReviewNote(ctl)) ==> alwaysRequiredNoteBelongsToRejection(\result)
  //@ ensures (inv(ctl) && canRequireReviewNote(ctl)) ==> stepRevisionNeverFalls(ctl, \result)
  return { ...ctl, noteNeeded: true };
}

/** Story: Review the opportunity I selected / A mode change applies only to a bound card (spec/staffReview.md) @throws {never} */
//@ pure
export function alwaysRequiredNoteBelongsToRejection(ctl: ReviewCtl): boolean {
  return !ctl.noteNeeded || ctl.mode === "RejectReview";
}

/** Story: Review the opportunity I selected / An old response cannot clear or move a newer selection (spec/staffReview.md) @throws {never} */
//@ pure
export function ownsReviewResponse(ctl: ReviewCtl, cardKey: string, revision: number): boolean {
  return ctl.cardKey !== "" && ctl.cardKey === cardKey && ctl.revision === revision;
}

/** Story: Review the opportunity I selected / An old response cannot clear or move a newer selection (spec/staffReview.md) @throws {never} */
//@ pure
export function canSettleReview(ctl: ReviewCtl, cardKey: string, revision: number): boolean {
  return ownsReviewResponse(ctl, cardKey, revision);
}

/** Story: Review the opportunity I selected / An old response cannot clear or move a newer selection (spec/staffReview.md) @throws {never} */
//@ pure
export function settleReview(ctl: ReviewCtl, cardKey: string, revision: number): ReviewCtl {
  //@ ensures (inv(ctl) && canSettleReview(ctl, cardKey, revision)) ==> alwaysRequiredNoteBelongsToRejection(\result)
  //@ ensures (inv(ctl) && canSettleReview(ctl, cardKey, revision)) ==> stepRevisionNeverFalls(ctl, \result)
  return { ...ctl, revision: exact_staffReview(ctl.revision + 1), mode: "IdleReview", noteNeeded: false };
}

/** Story: Review the opportunity I selected / An old response cannot clear or move a newer selection (spec/staffReview.md) @throws {never} */
//@ pure
export function stepRevisionNeverFalls(before: ReviewCtl, after: ReviewCtl): boolean {
  return after.revision >= before.revision;
}

/** Story: Review the opportunity I selected / An old response cannot clear or move a newer selection (spec/staffReview.md) @throws {never} */
//@ pure
export function sometimesReviewDraftOpens(ctl: ReviewCtl): boolean {
  return ctl.mode === "EditReview";
}

/** Story: Review the opportunity I selected / A plan preview belongs to the open revision under review (spec/staffReview.md) @throws {never} */
//@ pure
export function reviewPlanPreviewCurrent(pending: boolean, hasPlan: boolean, seenRevision: number, currentRevision: number, currentTime: number, deadline: number): boolean {
  return pending && hasPlan && reviewDeadline_reviewRevisionCurrent(seenRevision, currentRevision) && !reviewDeadline_reviewLate(currentTime, deadline);
}

/** Story: Review the opportunity I selected / A plan preview belongs to the open revision under review (spec/staffReview.md) @throws {never} */
//@ pure
export function lawPlanPreviewClosesAtDeadline(pending: boolean, hasPlan: boolean, revision: number, deadline: number): boolean {
  //@ ensures \result === true
  return !reviewPlanPreviewCurrent(pending, hasPlan, revision, revision, deadline, deadline);
}

/** Story: Review the opportunity I selected / A plan preview belongs to the open revision under review (spec/staffReview.md) @throws {never} */
//@ pure
export function lawPlanPreviewRefusesOlderRevision(currentTime: number, deadline: number, revision: number): boolean {
  //@ ensures \result === true
  return !reviewPlanPreviewCurrent(true, true, revision, exact_staffReview(revision + 1), currentTime, deadline);
}

/** Story: Review the opportunity I selected / Plan approval in the console waits for the selected preview (spec/staffReview.md) @throws {never} */
//@ pure
export function planPreviewMatchesCard(cardApp: string, previewApp: string, cardId: string, previewId: string, cardRevision: number, previewRevision: number, cardDeadline: number, previewDeadline: number): boolean {
  return cardApp === previewApp && cardId === previewId && reviewDeadline_reviewRevisionCurrent(cardRevision, previewRevision) && cardDeadline === previewDeadline;
}

/** Story: Review the opportunity I selected / Plan approval in the console waits for the selected preview (spec/staffReview.md) @throws {never} */
//@ pure
export function lawOlderPlanPreviewCannotEnableApproval(app: string, id: string, revision: number, deadline: number): boolean {
  //@ ensures \result === true
  return !planPreviewMatchesCard(app, app, id, id, exact_staffReview(revision + 1), revision, deadline, deadline);
}

function adapter_field_staffReview(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: ReviewCtl, event: Event): boolean {
  if (event.type === "bindCard") return canBindCard(current, event.cardKey);
  if (event.type === "changeReviewMode") return canChangeReviewMode(current);
  if (event.type === "requireReviewNote") return canRequireReviewNote(current);
  if (event.type === "settleReview") return canSettleReview(current, event.cardKey, event.revision);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: ReviewCtl, event: Event): ReviewCtl {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "bindCard") return canBindCard(current, event.cardKey) ? bindCard(current, event.cardKey) : current;
  if (event.type === "changeReviewMode") return canChangeReviewMode(current) ? changeReviewMode(current, event.requestedMode, event.togglePanel) : current;
  if (event.type === "requireReviewNote") return canRequireReviewNote(current) ? requireReviewNote(current) : current;
  if (event.type === "settleReview") return canSettleReview(current, event.cardKey, event.revision) ? settleReview(current, event.cardKey, event.revision) : current;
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
    if (type === "bindCard") { const r0 = Object.hasOwn(raw, "cardKey") ? raw["cardKey"] : undefined; const p0 = typeof r0 === "string" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "bindCard", cardKey: p0 }; }
    if (type === "changeReviewMode") { const r0 = Object.hasOwn(raw, "requestedMode") ? raw["requestedMode"] : undefined; const p0 = (r0 === "IdleReview" || r0 === "RejectReview" || r0 === "EditReview" || r0 === "RerollReview") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "togglePanel") ? raw["togglePanel"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "changeReviewMode", requestedMode: p0, togglePanel: p1 }; }
    if (type === "requireReviewNote") return { type: "requireReviewNote" };
    if (type === "settleReview") { const r0 = Object.hasOwn(raw, "cardKey") ? raw["cardKey"] : undefined; const p0 = typeof r0 === "string" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "revision") ? raw["revision"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; return { type: "settleReview", cardKey: p0, revision: p1 }; }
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
export function parseState(x: unknown): ReviewCtl | undefined {
  try {
    const parse_ReviewCtl = (v: unknown): ReviewCtl | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 4) return undefined; const f0_r0 = adapter_field_staffReview(o0, "cardKey"); const f0_v0 = typeof f0_r0 === "string" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_staffReview(o0, "revision"); const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_staffReview(o0, "mode"); const f0_v2 = (f0_r2 === "IdleReview" || f0_r2 === "RejectReview" || f0_r2 === "EditReview" || f0_r2 === "RerollReview") ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_staffReview(o0, "noteNeeded"); const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; return { cardKey: f0_v0, revision: f0_v1, mode: f0_v2, noteNeeded: f0_v3 }; };
    const parsed: ReviewCtl | undefined = parse_ReviewCtl(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): ReviewCtl {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_staffReview(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}

/** An element of a list, which must hold it. */
export function nth_staffReview<T>(xs: T[], i: number): T {
  if (!(0 <= i && i < xs.length)) throw new RangeError("the list index is outside the bounds of the list");
  return xs[i] as T;
}
