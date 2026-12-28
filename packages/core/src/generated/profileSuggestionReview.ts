// GENERATED from spec/profileSuggestionReview.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Review suggestions before they change my profile / A review starts with no authorized batch (spec/profileSuggestionReview.md) */
export type ReviewPhase = "Unchecked" | "NeedsItems" | "BatchUnavailable" | "ReadyToReview" | "CommandRefused" | "AcceptItem" | "RejectItem" | "PreviewEdit";
/** Story: Review suggestions before they change my profile / A review starts with no authorized batch (spec/profileSuggestionReview.md) */
export type ReviewVerb = "AcceptVerb" | "RejectVerb" | "EditVerb";
/** Story: Review suggestions before they change my profile / A review starts with no authorized batch (spec/profileSuggestionReview.md) */
export interface ReviewRequest { phase: ReviewPhase; metadataApproved: boolean; itemsApproved: boolean; commandBound: boolean }
/** Story: Review suggestions before they change my profile / A retried review command returns its stored result (spec/profileSuggestionReview.md) */
export type StoredReview = "StoredSaved" | "StoredDeleted" | "StoredPreview";

/** One variant per transition in the spec. */
export type Event =
  | { type: "checkBatch"; pending: boolean; ownerMatches: boolean; batchIdValid: boolean; revision: number; asOf: number; expiresAt: number }
  | { type: "checkItems"; itemCount: number; distinctIds: boolean; allItemsValid: boolean }
  | { type: "readCommand"; verb: ReviewVerb; tokenMatches: boolean; itemExists: boolean; scopeGiven: boolean; wordingGiven: boolean; wordingValid: boolean };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/profileSuggestionReview.md","transitions":{"checkBatch":"Story: Review suggestions before they change my profile / Only a current batch for the same person, app and chat enters review","checkItems":"Story: Review suggestions before they change my profile / Only a bounded batch of distinct, valid suggestions can be shown","readCommand":"Story: Review suggestions before they change my profile / A command targets this batch revision and one existing item"},"guards":{"checkBatch":"Story: Review suggestions before they change my profile / Only a current batch for the same person, app and chat enters review","checkItems":"Story: Review suggestions before they change my profile / Only a bounded batch of distinct, valid suggestions can be shown","readCommand":"Story: Review suggestions before they change my profile / A command targets this batch revision and one existing item"},"schemas":{"ReviewPhase":"Story: Review suggestions before they change my profile / A review starts with no authorized batch","ReviewVerb":"Story: Review suggestions before they change my profile / A review starts with no authorized batch","ReviewRequest":"Story: Review suggestions before they change my profile / A review starts with no authorized batch","StoredReview":"Story: Review suggestions before they change my profile / A retried review command returns its stored result"}};

/** Story: Review suggestions before they change my profile / A review starts with no authorized batch (spec/profileSuggestionReview.md) */
export const initial: ReviewRequest = { phase: "Unchecked", metadataApproved: false, itemsApproved: false, commandBound: false };
/** Story: Review suggestions before they change my profile / Only a bounded batch of distinct, valid suggestions can be shown (spec/profileSuggestionReview.md) */
export const maxSuggestions: number = 10;

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: ReviewRequest): boolean {
  return alwaysReviewNeedsEligibleBatch(current) && alwaysActionNeedsBoundCommand(current);
}

/** Story: Review suggestions before they change my profile / Only a current batch for the same person, app and chat enters review (spec/profileSuggestionReview.md) @throws {never} */
//@ pure
export function canCheckBatch(review: ReviewRequest): boolean {
  return review.phase === "Unchecked";
}

/** Story: Review suggestions before they change my profile / Only a current batch for the same person, app and chat enters review (spec/profileSuggestionReview.md) @throws {never} */
//@ pure
export function reviewBeforeExpiry(asOf: number, expiresAt: number): boolean {
  return asOf < expiresAt;
}

/** Story: Review suggestions before they change my profile / Only a current batch for the same person, app and chat enters review (spec/profileSuggestionReview.md) @throws {never} */
//@ pure
export function checkBatch(review: ReviewRequest, pending: boolean, ownerMatches: boolean, batchIdValid: boolean, revision: number, asOf: number, expiresAt: number): ReviewRequest {
  //@ ensures (inv(review) && canCheckBatch(review)) ==> alwaysReviewNeedsEligibleBatch(\result)
  //@ ensures (inv(review) && canCheckBatch(review)) ==> alwaysActionNeedsBoundCommand(\result)
  const local_0 = pending && ownerMatches && batchIdValid && revision > 0 && reviewBeforeExpiry(asOf, expiresAt);
  return { ...review, metadataApproved: local_0, phase: local_0 ? "NeedsItems" : "BatchUnavailable" };
}

/** Story: Review suggestions before they change my profile / Only a current batch for the same person, app and chat enters review (spec/profileSuggestionReview.md) @throws {never} */
//@ pure
export function lawDeadlineDoesNotIncludeExpiry(expiresAt: number): boolean {
  //@ ensures \result === true
  return !reviewBeforeExpiry(expiresAt, expiresAt);
}

/** Story: Review suggestions before they change my profile / Only a bounded batch of distinct, valid suggestions can be shown (spec/profileSuggestionReview.md) @throws {never} */
//@ pure
export function observedTimeAllowed(fromCalendar: boolean, observedAt: number, asOf: number): boolean {
  return fromCalendar || observedAt <= asOf;
}

/** Story: Review suggestions before they change my profile / Only a bounded batch of distinct, valid suggestions can be shown (spec/profileSuggestionReview.md) @throws {never} */
//@ pure
export function lawFutureGmailRefused(asOf: number): boolean {
  //@ ensures \result === true
  return !observedTimeAllowed(false, exact_profileSuggestionReview(asOf + 1), asOf);
}

/** Story: Review suggestions before they change my profile / Only a bounded batch of distinct, valid suggestions can be shown (spec/profileSuggestionReview.md) @throws {never} */
//@ pure
export function canCheckItems(review: ReviewRequest): boolean {
  return review.phase === "NeedsItems" && review.metadataApproved;
}

/** Story: Review suggestions before they change my profile / Only a bounded batch of distinct, valid suggestions can be shown (spec/profileSuggestionReview.md) @throws {never} */
//@ pure
export function checkItems(review: ReviewRequest, itemCount: number, distinctIds: boolean, allItemsValid: boolean): ReviewRequest {
  //@ ensures (inv(review) && canCheckItems(review)) ==> alwaysReviewNeedsEligibleBatch(\result)
  //@ ensures (inv(review) && canCheckItems(review)) ==> alwaysActionNeedsBoundCommand(\result)
  const local_1 = itemCount > 0 && itemCount <= maxSuggestions && distinctIds && allItemsValid;
  return { ...review, itemsApproved: local_1, phase: local_1 ? "ReadyToReview" : "BatchUnavailable" };
}

/** Story: Review suggestions before they change my profile / A command targets this batch revision and one existing item (spec/profileSuggestionReview.md) @throws {never} */
//@ pure
export function canReadCommand(review: ReviewRequest): boolean {
  return review.phase === "ReadyToReview" && review.metadataApproved && review.itemsApproved;
}

/** Story: Review suggestions before they change my profile / A command targets this batch revision and one existing item (spec/profileSuggestionReview.md) @throws {never} */
//@ pure
export function readCommand(review: ReviewRequest, verb: ReviewVerb, tokenMatches: boolean, itemExists: boolean, scopeGiven: boolean, wordingGiven: boolean, wordingValid: boolean): ReviewRequest {
  //@ ensures (inv(review) && canReadCommand(review)) ==> alwaysReviewNeedsEligibleBatch(\result)
  //@ ensures (inv(review) && canReadCommand(review)) ==> alwaysActionNeedsBoundCommand(\result)
  const local_2 = tokenMatches && itemExists;
  const local_3: ReviewPhase = !local_2 ? "CommandRefused" : (verb === "AcceptVerb" && scopeGiven && !wordingGiven ? "AcceptItem" : (verb === "RejectVerb" && !scopeGiven && !wordingGiven ? "RejectItem" : (verb === "EditVerb" && !scopeGiven && wordingGiven && wordingValid ? "PreviewEdit" : "CommandRefused")));
  return { ...review, phase: local_3, commandBound: local_2 };
}

/** Story: Review suggestions before they change my profile / A review action requires an eligible batch and a bound command (spec/profileSuggestionReview.md) @throws {never} */
//@ pure
export function alwaysReviewNeedsEligibleBatch(review: ReviewRequest): boolean {
  return !(review.phase === "ReadyToReview" || review.phase === "AcceptItem" || review.phase === "RejectItem" || review.phase === "PreviewEdit") || (review.metadataApproved && review.itemsApproved);
}

/** Story: Review suggestions before they change my profile / A review action requires an eligible batch and a bound command (spec/profileSuggestionReview.md) @throws {never} */
//@ pure
export function alwaysActionNeedsBoundCommand(review: ReviewRequest): boolean {
  return !(review.phase === "AcceptItem" || review.phase === "RejectItem" || review.phase === "PreviewEdit") || review.commandBound;
}

/** Story: Review suggestions before they change my profile / A retried review command returns its stored result (spec/profileSuggestionReview.md) @throws {never} */
//@ pure
export function storedReviewReplays(stored: StoredReview, ownerExists: boolean, sameRequest: boolean, revisionCurrent: boolean, beforeExpiry: boolean): boolean {
  return ownerExists && sameRequest && (stored !== "StoredPreview" || (revisionCurrent && beforeExpiry));
}

/** Story: Review suggestions before they change my profile / A retried review command returns its stored result (spec/profileSuggestionReview.md) @throws {never} */
//@ pure
export function lawReplayNeedsOwner(sameRequest: boolean, revisionCurrent: boolean, beforeExpiry: boolean): boolean {
  //@ ensures \result === true
  return !storedReviewReplays("StoredSaved", false, sameRequest, revisionCurrent, beforeExpiry);
}

/** Story: Review suggestions before they change my profile / A retried review command returns its stored result (spec/profileSuggestionReview.md) @throws {never} */
//@ pure
export function lawStalePreviewNotReplayed(beforeExpiry: boolean): boolean {
  //@ ensures \result === true
  return !storedReviewReplays("StoredPreview", true, true, false, beforeExpiry);
}

/** Story: Review suggestions before they change my profile / A member can reach review, accept, reject and edit (spec/profileSuggestionReview.md) @throws {never} */
//@ pure
export function sometimesReadyToReview(review: ReviewRequest): boolean {
  return review.phase === "ReadyToReview";
}

/** Story: Review suggestions before they change my profile / A member can reach review, accept, reject and edit (spec/profileSuggestionReview.md) @throws {never} */
//@ pure
export function sometimesCanAccept(review: ReviewRequest): boolean {
  return review.phase === "AcceptItem";
}

/** Story: Review suggestions before they change my profile / A member can reach review, accept, reject and edit (spec/profileSuggestionReview.md) @throws {never} */
//@ pure
export function sometimesCanReject(review: ReviewRequest): boolean {
  return review.phase === "RejectItem";
}

/** Story: Review suggestions before they change my profile / A member can reach review, accept, reject and edit (spec/profileSuggestionReview.md) @throws {never} */
//@ pure
export function sometimesCanEdit(review: ReviewRequest): boolean {
  return review.phase === "PreviewEdit";
}

/** Story: Review suggestions before they change my profile / A member can reach review, accept, reject and edit (spec/profileSuggestionReview.md) @throws {never} */
//@ pure
export function sometimesBatchUnavailable(review: ReviewRequest): boolean {
  return review.phase === "BatchUnavailable";
}

function adapter_field_profileSuggestionReview(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: ReviewRequest, event: Event): boolean {
  if (event.type === "checkBatch") return canCheckBatch(current);
  if (event.type === "checkItems") return canCheckItems(current);
  if (event.type === "readCommand") return canReadCommand(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: ReviewRequest, event: Event): ReviewRequest {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "checkBatch") return canCheckBatch(current) ? checkBatch(current, event.pending, event.ownerMatches, event.batchIdValid, event.revision, event.asOf, event.expiresAt) : current;
  if (event.type === "checkItems") return canCheckItems(current) ? checkItems(current, event.itemCount, event.distinctIds, event.allItemsValid) : current;
  if (event.type === "readCommand") return canReadCommand(current) ? readCommand(current, event.verb, event.tokenMatches, event.itemExists, event.scopeGiven, event.wordingGiven, event.wordingValid) : current;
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
    if (type === "checkBatch") { const r0 = Object.hasOwn(raw, "pending") ? raw["pending"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "ownerMatches") ? raw["ownerMatches"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "batchIdValid") ? raw["batchIdValid"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "revision") ? raw["revision"] : undefined; const p3 = typeof r3 === "number" && Number.isSafeInteger(r3) ? r3 + 0 : undefined; if (p3 === undefined) return undefined; const r4 = Object.hasOwn(raw, "asOf") ? raw["asOf"] : undefined; const p4 = typeof r4 === "number" && Number.isSafeInteger(r4) ? r4 + 0 : undefined; if (p4 === undefined) return undefined; const r5 = Object.hasOwn(raw, "expiresAt") ? raw["expiresAt"] : undefined; const p5 = typeof r5 === "number" && Number.isSafeInteger(r5) ? r5 + 0 : undefined; if (p5 === undefined) return undefined; return { type: "checkBatch", pending: p0, ownerMatches: p1, batchIdValid: p2, revision: p3, asOf: p4, expiresAt: p5 }; }
    if (type === "checkItems") { const r0 = Object.hasOwn(raw, "itemCount") ? raw["itemCount"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "distinctIds") ? raw["distinctIds"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "allItemsValid") ? raw["allItemsValid"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "checkItems", itemCount: p0, distinctIds: p1, allItemsValid: p2 }; }
    if (type === "readCommand") { const r0 = Object.hasOwn(raw, "verb") ? raw["verb"] : undefined; const p0 = (r0 === "AcceptVerb" || r0 === "RejectVerb" || r0 === "EditVerb") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "tokenMatches") ? raw["tokenMatches"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "itemExists") ? raw["itemExists"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "scopeGiven") ? raw["scopeGiven"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; const r4 = Object.hasOwn(raw, "wordingGiven") ? raw["wordingGiven"] : undefined; const p4 = typeof r4 === "boolean" ? r4 : undefined; if (p4 === undefined) return undefined; const r5 = Object.hasOwn(raw, "wordingValid") ? raw["wordingValid"] : undefined; const p5 = typeof r5 === "boolean" ? r5 : undefined; if (p5 === undefined) return undefined; return { type: "readCommand", verb: p0, tokenMatches: p1, itemExists: p2, scopeGiven: p3, wordingGiven: p4, wordingValid: p5 }; }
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
export function parseState(x: unknown): ReviewRequest | undefined {
  try {
    const parse_ReviewRequest = (v: unknown): ReviewRequest | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 4) return undefined; const f0_r0 = adapter_field_profileSuggestionReview(o0, "phase"); const f0_v0 = (f0_r0 === "Unchecked" || f0_r0 === "NeedsItems" || f0_r0 === "BatchUnavailable" || f0_r0 === "ReadyToReview" || f0_r0 === "CommandRefused" || f0_r0 === "AcceptItem" || f0_r0 === "RejectItem" || f0_r0 === "PreviewEdit") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_profileSuggestionReview(o0, "metadataApproved"); const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_profileSuggestionReview(o0, "itemsApproved"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_profileSuggestionReview(o0, "commandBound"); const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; return { phase: f0_v0, metadataApproved: f0_v1, itemsApproved: f0_v2, commandBound: f0_v3 }; };
    const parsed: ReviewRequest | undefined = parse_ReviewRequest(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): ReviewRequest {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_profileSuggestionReview(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}
