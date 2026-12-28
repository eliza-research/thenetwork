// GENERATED from spec/crewOffer.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Opt in to a recurring crew / An open offer records who was invited (spec/crewOffer.md) */
export type CrewOfferPhase = "Unopened" | "Open" | "Resolved";
/** Story: Opt in to a recurring crew / An open offer records who was invited (spec/crewOffer.md) */
export interface CrewOfferState { phase: CrewOfferPhase; offered: string[]; yes: string[]; no: string[] }

/** One variant per transition in the spec. */
export type Event =
  | { type: "openOffer"; invitees: string[] }
  | { type: "extendOffer"; memberId: string; enjoyedPlan: boolean }
  | { type: "recordCrewAnswer"; memberId: string; accepted: boolean }
  | { type: "finishCrewAnswers" }
  | { type: "expireCrewOffer"; elapsedMs: number }
  | { type: "forgetCrewInvitee"; memberId: string };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/crewOffer.md","transitions":{"openOffer":"Story: Opt in to a recurring crew / An open offer records who was invited","extendOffer":"Story: Opt in to a recurring crew / An open offer records who was invited","recordCrewAnswer":"Story: Opt in to a recurring crew / Each invited member can reply once","finishCrewAnswers":"Story: Opt in to a recurring crew / An offer resolves after every reply or once more than three days pass","expireCrewOffer":"Story: Opt in to a recurring crew / An offer resolves after every reply or once more than three days pass","forgetCrewInvitee":"Story: Opt in to a recurring crew / Erasing a member removes their invitation and answer"},"guards":{"openOffer":"Story: Opt in to a recurring crew / An open offer records who was invited","extendOffer":"Story: Opt in to a recurring crew / An open offer records who was invited","recordCrewAnswer":"Story: Opt in to a recurring crew / Each invited member can reply once","finishCrewAnswers":"Story: Opt in to a recurring crew / An offer resolves after every reply or once more than three days pass","expireCrewOffer":"Story: Opt in to a recurring crew / An offer resolves after every reply or once more than three days pass","forgetCrewInvitee":"Story: Opt in to a recurring crew / Erasing a member removes their invitation and answer"},"schemas":{"CrewOfferPhase":"Story: Opt in to a recurring crew / An open offer records who was invited","CrewOfferState":"Story: Opt in to a recurring crew / An open offer records who was invited"}};

/** Story: Opt in to a recurring crew / An open offer records who was invited (spec/crewOffer.md) */
export const initial: CrewOfferState = { phase: "Unopened", offered: ([] as string[]), yes: ([] as string[]), no: ([] as string[]) };
/** Story: Opt in to a recurring crew / An offer resolves after every reply or once more than three days pass (spec/crewOffer.md) */
export const crewOfferWindowMs: number = 259200000;

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: CrewOfferState): boolean {
  return alwaysAnswersComeFromInvitees(current);
}

/** Story: Opt in to a recurring crew / An open offer records who was invited (spec/crewOffer.md) @throws {never} */
//@ pure
export function canOpenOffer(offer: CrewOfferState): boolean {
  return offer.phase === "Unopened";
}

/** Story: Opt in to a recurring crew / An open offer records who was invited (spec/crewOffer.md) @throws {never} */
//@ pure
export function openOffer(offer: CrewOfferState, invitees: string[]): CrewOfferState {
  //@ ensures (inv(offer) && canOpenOffer(offer)) ==> alwaysAnswersComeFromInvitees(\result)
  //@ ensures (inv(offer) && canOpenOffer(offer)) ==> stepResolvedOfferStaysClosed(offer, \result)
  return { phase: "Open", offered: invitees, yes: ([] as string[]), no: ([] as string[]) };
}

/** Story: Opt in to a recurring crew / An open offer records who was invited (spec/crewOffer.md) @throws {never} */
//@ pure
export function canExtendOffer(offer: CrewOfferState, memberId: string, enjoyedPlan: boolean): boolean {
  return offer.phase === "Open" && enjoyedPlan && !offer.offered.includes(memberId);
}

/** Story: Opt in to a recurring crew / An open offer records who was invited (spec/crewOffer.md) @throws {never} */
//@ pure
export function extendOffer(offer: CrewOfferState, memberId: string, enjoyedPlan: boolean): CrewOfferState {
  //@ ensures (inv(offer) && canExtendOffer(offer, memberId, enjoyedPlan)) ==> alwaysAnswersComeFromInvitees(\result)
  //@ ensures (inv(offer) && canExtendOffer(offer, memberId, enjoyedPlan)) ==> stepResolvedOfferStaysClosed(offer, \result)
  return { ...offer, offered: offer.offered.concat([memberId]) };
}

/** Story: Opt in to a recurring crew / Each invited member can reply once (spec/crewOffer.md) @throws {never} */
//@ pure
export function canRecordCrewAnswer(offer: CrewOfferState, memberId: string): boolean {
  return offer.phase === "Open" && offer.offered.includes(memberId) && !offer.yes.includes(memberId) && !offer.no.includes(memberId);
}

/** Story: Opt in to a recurring crew / Each invited member can reply once (spec/crewOffer.md) @throws {never} */
//@ pure
export function recordCrewAnswer(offer: CrewOfferState, memberId: string, accepted: boolean): CrewOfferState {
  //@ ensures (inv(offer) && canRecordCrewAnswer(offer, memberId)) ==> alwaysAnswersComeFromInvitees(\result)
  //@ ensures (inv(offer) && canRecordCrewAnswer(offer, memberId)) ==> stepResolvedOfferStaysClosed(offer, \result)
  return accepted ? ({ ...offer, yes: offer.yes.concat([memberId]) } as CrewOfferState) : ({ ...offer, no: offer.no.concat([memberId]) } as CrewOfferState);
}

/** Story: Opt in to a recurring crew / Each invited member can reply once (spec/crewOffer.md) @throws {never} */
//@ pure
export function alwaysAnswersComeFromInvitees(offer: CrewOfferState): boolean {
  return !offer.yes.some((id: string) => !offer.offered.includes(id)) && !offer.no.some((id: string) => !offer.offered.includes(id));
}

/** Story: Opt in to a recurring crew / A crew reply follows acceptance of its exact offer (spec/crewOffer.md) @throws {never} */
//@ pure
export function crewOfferReplyCurrent(memberReply: boolean, accepted: boolean, openedAt: number, stagedAt: number, acceptedAt: number, receivedAt: number, now: number): boolean {
  return memberReply && accepted && openedAt <= stagedAt && stagedAt <= acceptedAt && acceptedAt <= receivedAt && receivedAt <= now && exact_crewOffer(now - openedAt) <= crewOfferWindowMs;
}

/** Story: Opt in to a recurring crew / A crew reply follows acceptance of its exact offer (spec/crewOffer.md) @throws {never} */
//@ pure
export function lawCrewReplyNeedsExactAcceptance(memberReply: boolean, openedAt: number, stagedAt: number, acceptedAt: number, receivedAt: number, now: number): boolean {
  //@ ensures \result === true
  return !crewOfferReplyCurrent(memberReply, false, openedAt, stagedAt, acceptedAt, receivedAt, now);
}

/** Story: Opt in to a recurring crew / An offer resolves after every reply or once more than three days pass (spec/crewOffer.md) @throws {never} */
//@ pure
export function canFinishCrewAnswers(offer: CrewOfferState): boolean {
  return offer.phase === "Open" && exact_crewOffer(offer.yes.length + offer.no.length) >= offer.offered.length;
}

/** Story: Opt in to a recurring crew / An offer resolves after every reply or once more than three days pass (spec/crewOffer.md) @throws {never} */
//@ pure
export function finishCrewAnswers(offer: CrewOfferState): CrewOfferState {
  //@ ensures (inv(offer) && canFinishCrewAnswers(offer)) ==> alwaysAnswersComeFromInvitees(\result)
  //@ ensures (inv(offer) && canFinishCrewAnswers(offer)) ==> stepResolvedOfferStaysClosed(offer, \result)
  return { ...offer, phase: "Resolved" };
}

/** Story: Opt in to a recurring crew / An offer resolves after every reply or once more than three days pass (spec/crewOffer.md) @throws {never} */
//@ pure
export function canExpireCrewOffer(offer: CrewOfferState, elapsedMs: number): boolean {
  return offer.phase === "Open" && elapsedMs > crewOfferWindowMs;
}

/** Story: Opt in to a recurring crew / An offer resolves after every reply or once more than three days pass (spec/crewOffer.md) @throws {never} */
//@ pure
export function expireCrewOffer(offer: CrewOfferState, elapsedMs: number): CrewOfferState {
  //@ ensures (inv(offer) && canExpireCrewOffer(offer, elapsedMs)) ==> alwaysAnswersComeFromInvitees(\result)
  //@ ensures (inv(offer) && canExpireCrewOffer(offer, elapsedMs)) ==> stepResolvedOfferStaysClosed(offer, \result)
  return { ...offer, phase: "Resolved" };
}

/** Story: Opt in to a recurring crew / An offer resolves after every reply or once more than three days pass (spec/crewOffer.md) @throws {never} */
//@ pure
export function stepResolvedOfferStaysClosed(before: CrewOfferState, after: CrewOfferState): boolean {
  return !(before.phase === "Resolved") || after.phase === "Resolved";
}

/** Story: Opt in to a recurring crew / An offer resolves after every reply or once more than three days pass (spec/crewOffer.md) @throws {never} */
//@ pure
export function sometimesResolvedWithAllAnswers(offer: CrewOfferState): boolean {
  return offer.phase === "Resolved" && offer.offered.length > 0 && exact_crewOffer(offer.yes.length + offer.no.length) === offer.offered.length;
}

/** Story: Opt in to a recurring crew / An offer resolves after every reply or once more than three days pass (spec/crewOffer.md) @throws {never} */
//@ pure
export function sometimesCrewOfferClosesWithRepliesMissing(offer: CrewOfferState): boolean {
  return offer.phase === "Resolved" && exact_crewOffer(offer.yes.length + offer.no.length) < offer.offered.length;
}

/** Story: Opt in to a recurring crew / Erasing a member removes their invitation and answer (spec/crewOffer.md) @throws {never} */
//@ pure
export function canForgetCrewInvitee(offer: CrewOfferState): boolean {
  return offer.phase !== "Unopened";
}

/** Story: Opt in to a recurring crew / Erasing a member removes their invitation and answer (spec/crewOffer.md) @throws {never} */
//@ pure
export function forgetCrewInvitee(offer: CrewOfferState, memberId: string): CrewOfferState {
  //@ ensures (inv(offer) && canForgetCrewInvitee(offer)) ==> alwaysAnswersComeFromInvitees(\result)
  //@ ensures (inv(offer) && canForgetCrewInvitee(offer)) ==> stepResolvedOfferStaysClosed(offer, \result)
  return { ...offer, offered: offer.offered.filter((id: string) => id !== memberId), yes: offer.yes.filter((id: string) => id !== memberId), no: offer.no.filter((id: string) => id !== memberId) };
}

/** Story: Meet in a new recurring session / A new recurring session needs a currently usable time (spec/crewOffer.md) @throws {never} */
//@ pure
export function crewMemberWindowAvailable(present: boolean, noNearbyBooking: boolean, statedAllows: boolean): boolean {
  return present && noNearbyBooking && statedAllows;
}

/** Story: Meet in a new recurring session / A new recurring session uses a current public venue (spec/crewOffer.md) @throws {never} */
//@ pure
export function crewSessionVenueAllowed(isPublic: boolean, sameCity: boolean, supportsActivity: boolean, fullWindowOpen: boolean): boolean {
  return isPublic && sameCity && supportsActivity && fullWindowOpen;
}

/** Story: Meet in a new recurring session / A new recurring session uses a current public venue (spec/crewOffer.md) @throws {never} */
//@ pure
export function lawCrewCannotUseAClosingVenue(isPublic: boolean, sameCity: boolean, supportsActivity: boolean): boolean {
  //@ ensures \result === true
  return !crewSessionVenueAllowed(isPublic, sameCity, supportsActivity, false);
}

/** Story: Take over the recurring crew / Handoff counts booked sessions that reached feedback (spec/crewOffer.md) @throws {never} */
//@ pure
export function crewHandoffDue(openSession: boolean, completedCount: number, requiredCount: number): boolean {
  return !openSession && completedCount >= requiredCount;
}

function adapter_field_crewOffer(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: CrewOfferState, event: Event): boolean {
  if (event.type === "openOffer") return canOpenOffer(current);
  if (event.type === "extendOffer") return canExtendOffer(current, event.memberId, event.enjoyedPlan);
  if (event.type === "recordCrewAnswer") return canRecordCrewAnswer(current, event.memberId);
  if (event.type === "finishCrewAnswers") return canFinishCrewAnswers(current);
  if (event.type === "expireCrewOffer") return canExpireCrewOffer(current, event.elapsedMs);
  if (event.type === "forgetCrewInvitee") return canForgetCrewInvitee(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: CrewOfferState, event: Event): CrewOfferState {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "openOffer") return canOpenOffer(current) ? openOffer(current, event.invitees) : current;
  if (event.type === "extendOffer") return canExtendOffer(current, event.memberId, event.enjoyedPlan) ? extendOffer(current, event.memberId, event.enjoyedPlan) : current;
  if (event.type === "recordCrewAnswer") return canRecordCrewAnswer(current, event.memberId) ? recordCrewAnswer(current, event.memberId, event.accepted) : current;
  if (event.type === "finishCrewAnswers") return canFinishCrewAnswers(current) ? finishCrewAnswers(current) : current;
  if (event.type === "expireCrewOffer") return canExpireCrewOffer(current, event.elapsedMs) ? expireCrewOffer(current, event.elapsedMs) : current;
  if (event.type === "forgetCrewInvitee") return canForgetCrewInvitee(current) ? forgetCrewInvitee(current, event.memberId) : current;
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
    if (type === "openOffer") { const r0 = Object.hasOwn(raw, "invitees") ? raw["invitees"] : undefined; const p0 = ((v0: unknown): string[] | undefined => { if (!Array.isArray(v0)) return undefined; const out0: string[] = new Array(v0.length); for (let i0 = 0; i0 < v0.length; i0++) { if (!Object.hasOwn(v0, i0)) return undefined; const r0 = v0[i0]; const item0 = typeof r0 === "string" ? r0 : undefined; if (item0 === undefined) return undefined; out0[i0] = item0; } return out0; })(r0); if (p0 === undefined) return undefined; return { type: "openOffer", invitees: p0 }; }
    if (type === "extendOffer") { const r0 = Object.hasOwn(raw, "memberId") ? raw["memberId"] : undefined; const p0 = typeof r0 === "string" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "enjoyedPlan") ? raw["enjoyedPlan"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "extendOffer", memberId: p0, enjoyedPlan: p1 }; }
    if (type === "recordCrewAnswer") { const r0 = Object.hasOwn(raw, "memberId") ? raw["memberId"] : undefined; const p0 = typeof r0 === "string" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "accepted") ? raw["accepted"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "recordCrewAnswer", memberId: p0, accepted: p1 }; }
    if (type === "finishCrewAnswers") return { type: "finishCrewAnswers" };
    if (type === "expireCrewOffer") { const r0 = Object.hasOwn(raw, "elapsedMs") ? raw["elapsedMs"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; return { type: "expireCrewOffer", elapsedMs: p0 }; }
    if (type === "forgetCrewInvitee") { const r0 = Object.hasOwn(raw, "memberId") ? raw["memberId"] : undefined; const p0 = typeof r0 === "string" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "forgetCrewInvitee", memberId: p0 }; }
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
export function parseState(x: unknown): CrewOfferState | undefined {
  try {
    const parse_CrewOfferState = (v: unknown): CrewOfferState | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 4) return undefined; const f0_r0 = adapter_field_crewOffer(o0, "phase"); const f0_v0 = (f0_r0 === "Unopened" || f0_r0 === "Open" || f0_r0 === "Resolved") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_crewOffer(o0, "offered"); const f0_v1 = ((v1: unknown): string[] | undefined => { if (!Array.isArray(v1)) return undefined; const out1: string[] = new Array(v1.length); for (let i1 = 0; i1 < v1.length; i1++) { const r1 = adapter_field_crewOffer(v1, i1); const item1 = typeof r1 === "string" ? r1 : undefined; if (item1 === undefined) return undefined; out1[i1] = item1; } return out1; })(f0_r1); if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_crewOffer(o0, "yes"); const f0_v2 = ((v1: unknown): string[] | undefined => { if (!Array.isArray(v1)) return undefined; const out1: string[] = new Array(v1.length); for (let i1 = 0; i1 < v1.length; i1++) { const r1 = adapter_field_crewOffer(v1, i1); const item1 = typeof r1 === "string" ? r1 : undefined; if (item1 === undefined) return undefined; out1[i1] = item1; } return out1; })(f0_r2); if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_crewOffer(o0, "no"); const f0_v3 = ((v1: unknown): string[] | undefined => { if (!Array.isArray(v1)) return undefined; const out1: string[] = new Array(v1.length); for (let i1 = 0; i1 < v1.length; i1++) { const r1 = adapter_field_crewOffer(v1, i1); const item1 = typeof r1 === "string" ? r1 : undefined; if (item1 === undefined) return undefined; out1[i1] = item1; } return out1; })(f0_r3); if (f0_v3 === undefined) return undefined; return { phase: f0_v0, offered: f0_v1, yes: f0_v2, no: f0_v3 }; };
    const parsed: CrewOfferState | undefined = parse_CrewOfferState(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): CrewOfferState {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_crewOffer(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}
