// GENERATED from spec/memberRequestJourney.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type MemberRequestPhase as memberRequest_MemberRequestPhase, type MemberRequestFlow as memberRequest_MemberRequestFlow, learnDuringRequestIntake as memberRequest_learnDuringRequestIntake, lawDirectRequestPassesInterview as memberRequest_lawDirectRequestPassesInterview, initial as memberRequest_initial, sameStandingRequest as memberRequest_sameStandingRequest, requestInReuseWindow as memberRequest_requestInReuseWindow, canCheckRequestAdmission as memberRequest_canCheckRequestAdmission, checkRequestAdmission as memberRequest_checkRequestAdmission, canRouteRepeatedRequest as memberRequest_canRouteRepeatedRequest, routeRepeatedRequest as memberRequest_routeRepeatedRequest, canRouteNewRequest as memberRequest_canRouteNewRequest, routeNewRequest as memberRequest_routeNewRequest, memberRequestWithdrawable as memberRequest_memberRequestWithdrawable, withdrawnRequestKeepsOpportunity as memberRequest_withdrawnRequestKeepsOpportunity, requesterHearsOpportunityClose as memberRequest_requesterHearsOpportunityClose, lawWithdrawnRequestHearsNoClose as memberRequest_lawWithdrawnRequestHearsNoClose, lawEndedOpportunityIsNotKept as memberRequest_lawEndedOpportunityIsNotKept, canApplyRequestWithdrawal as memberRequest_canApplyRequestWithdrawal, applyRequestWithdrawal as memberRequest_applyRequestWithdrawal, immediateRetryMs as memberRequest_immediateRetryMs, scheduledRetryMs as memberRequest_scheduledRetryMs, requesterConfirmCooldownMs as memberRequest_requesterConfirmCooldownMs, scheduledRequestLifetimeMs as memberRequest_scheduledRequestLifetimeMs, waitingMemberRequest as memberRequest_waitingMemberRequest, requesterConfirmationAllowsRetry as memberRequest_requesterConfirmationAllowsRetry, immediateRequestRetryReady as memberRequest_immediateRequestRetryReady, immediateRequestSearchAllowed as memberRequest_immediateRequestSearchAllowed, lawImmediateRetryNeedsEligibleWaitingMember as memberRequest_lawImmediateRetryNeedsEligibleWaitingMember, scheduledRequestRetryReady as memberRequest_scheduledRequestRetryReady, canRouteImmediateRequestRetry as memberRequest_canRouteImmediateRequestRetry, routeImmediateRequestRetry as memberRequest_routeImmediateRequestRetry, canConsiderScheduledRequestRetry as memberRequest_canConsiderScheduledRequestRetry, considerScheduledRequestRetry as memberRequest_considerScheduledRequestRetry, canRouteScheduledRequestRetry as memberRequest_canRouteScheduledRequestRetry, routeScheduledRequestRetry as memberRequest_routeScheduledRequestRetry, requestDesireWithdrawn as memberRequest_requestDesireWithdrawn, primeMemberRequest as memberRequest_primeMemberRequest, canReadRequestCandidates as memberRequest_canReadRequestCandidates, readRequestCandidates as memberRequest_readRequestCandidates, lawWithdrawalPreventsRequestPriming as memberRequest_lawWithdrawalPreventsRequestPriming, stepRequestReviewFollowsSearch as memberRequest_stepRequestReviewFollowsSearch, sometimesReviewsMemberRequest as memberRequest_sometimesReviewsMemberRequest, sometimesFindsNoRequestCandidate as memberRequest_sometimesFindsNoRequestCandidate, sometimesWithdrawsMemberRequest as memberRequest_sometimesWithdrawsMemberRequest } from "./memberRequest.ts";

/** Story: Keep control of my request for an introduction / A repeat ask keeps the current request (spec/memberRequestJourney.md) */
export type RequestView = "NoRequest" | "WaitingForCandidate" | "PendingReview" | "WithdrawnRequest";
/** Story: Keep control of my request for an introduction / A repeat ask keeps the current request (spec/memberRequestJourney.md) */
export interface MemberRequestJourney { candidateAvailable: boolean; request: RequestView; requestCount: number; attempts: number }
/** Story: Keep control of my request for an introduction / A repeat ask keeps the current request (spec/memberRequestJourney.md) */
export type RequestEffect = "ReviewQueued" | "ReviewCleared" | "ParticipantContacted";
/** Story: Keep control of my request for an introduction / A repeat ask keeps the current request (spec/memberRequestJourney.md) */
export interface RequestUpdate { state: MemberRequestJourney; out: RequestEffect[] }

/** One variant per transition in the spec. */
export type Event =
  | { type: "textRequest" }
  | { type: "candidateArrives" }
  | { type: "textWithdrawal" }
  | { type: "restartJourney" };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/memberRequestJourney.md","transitions":{"textRequest":"Story: Keep control of my request for an introduction / A repeat ask keeps the current request","candidateArrives":"Story: Keep control of my request for an introduction / A newly available candidate can take the waiting search to review","textWithdrawal":"Story: Keep control of my request for an introduction / Withdrawal clears a waiting review and remains closed after restart","restartJourney":"Story: Keep control of my request for an introduction / Withdrawal clears a waiting review and remains closed after restart"},"guards":{"textRequest":"Story: Keep control of my request for an introduction / A repeat ask keeps the current request","candidateArrives":"Story: Keep control of my request for an introduction / A newly available candidate can take the waiting search to review","textWithdrawal":"Story: Keep control of my request for an introduction / Withdrawal clears a waiting review and remains closed after restart","restartJourney":"Story: Keep control of my request for an introduction / Withdrawal clears a waiting review and remains closed after restart"},"schemas":{"RequestView":"Story: Keep control of my request for an introduction / A repeat ask keeps the current request","MemberRequestJourney":"Story: Keep control of my request for an introduction / A repeat ask keeps the current request","RequestEffect":"Story: Keep control of my request for an introduction / A repeat ask keeps the current request","RequestUpdate":"Story: Keep control of my request for an introduction / A repeat ask keeps the current request"}};

/** Story: Keep control of my request for an introduction / A repeat ask keeps the current request (spec/memberRequestJourney.md) */
export const initial: MemberRequestJourney = { candidateAvailable: false, request: "NoRequest", requestCount: 0, attempts: 0 };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: MemberRequestJourney): boolean {
  return true;
}

/** Story: Keep control of my request for an introduction / A repeat ask keeps the current request (spec/memberRequestJourney.md) @throws {never} */
//@ pure
export function offerFor(candidateAvailable: boolean): RequestView {
  return candidateAvailable ? "PendingReview" : "WaitingForCandidate";
}

/** Story: Keep control of my request for an introduction / A repeat ask keeps the current request (spec/memberRequestJourney.md) @throws {never} */
//@ pure
export function effectsFor(candidateAvailable: boolean): RequestEffect[] {
  return candidateAvailable ? (["ReviewQueued"] as RequestEffect[]) : ([] as RequestEffect[]);
}

/** Story: Keep control of my request for an introduction / A repeat ask keeps the current request (spec/memberRequestJourney.md) @throws {never} */
//@ pure
export function canTextRequest(s: MemberRequestJourney): boolean {
  return true;
}

/** Story: Keep control of my request for an introduction / A repeat ask keeps the current request (spec/memberRequestJourney.md) @throws {never} */
//@ pure
export function textRequest(s: MemberRequestJourney): RequestUpdate {
  //@ ensures (inv(s) && canTextRequest(s)) ==> stepNoParticipantContactedBeforeReview(s, \result.state, \result.out)
  //@ ensures (inv(s) && canTextRequest(s)) ==> stepAWithdrawnRequestNeedsNewAsk(s, "textRequest", \result.state)
  return s.request === "WaitingForCandidate" || s.request === "PendingReview" ? ({ state: s, out: ([] as RequestEffect[]) } as RequestUpdate) : ({ state: ({ ...s, request: offerFor(s.candidateAvailable), requestCount: exact_memberRequestJourney(s.requestCount + 1), attempts: 1 } as MemberRequestJourney), out: effectsFor(s.candidateAvailable) } as RequestUpdate);
}

/** Story: Keep control of my request for an introduction / A repeat ask keeps the current request (spec/memberRequestJourney.md) @throws {never} */
//@ pure
export function stepNoParticipantContactedBeforeReview(before: MemberRequestJourney, after: MemberRequestJourney, out: RequestEffect[]): boolean {
  return !out.some((effect: RequestEffect) => effect === "ParticipantContacted");
}

/** Story: Keep control of my request for an introduction / A repeat ask keeps the current request (spec/memberRequestJourney.md) @throws {never} */
//@ pure
export function sometimesWaits(s: MemberRequestJourney): boolean {
  return s.request === "WaitingForCandidate";
}

/** Story: Keep control of my request for an introduction / A repeat ask keeps the current request (spec/memberRequestJourney.md) @throws {never} */
//@ pure
export function sometimesRequestsReview(s: MemberRequestJourney): boolean {
  return s.request === "PendingReview";
}

/** Story: Keep control of my request for an introduction / A newly available candidate can take the waiting search to review (spec/memberRequestJourney.md) @throws {never} */
//@ pure
export function canCandidateArrives(s: MemberRequestJourney): boolean {
  return true;
}

/** Story: Keep control of my request for an introduction / A newly available candidate can take the waiting search to review (spec/memberRequestJourney.md) @throws {never} */
//@ pure
export function candidateArrives(s: MemberRequestJourney): RequestUpdate {
  //@ ensures (inv(s) && canCandidateArrives(s)) ==> stepNoParticipantContactedBeforeReview(s, \result.state, \result.out)
  //@ ensures (inv(s) && canCandidateArrives(s)) ==> stepAWithdrawnRequestNeedsNewAsk(s, "candidateArrives", \result.state)
  return s.candidateAvailable ? ({ state: s, out: ([] as RequestEffect[]) } as RequestUpdate) : (s.request === "WaitingForCandidate" ? ({ state: ({ ...s, candidateAvailable: true, request: "PendingReview", attempts: exact_memberRequestJourney(s.attempts + 1) } as MemberRequestJourney), out: (["ReviewQueued"] as RequestEffect[]) } as RequestUpdate) : ({ state: ({ ...s, candidateAvailable: true } as MemberRequestJourney), out: ([] as RequestEffect[]) } as RequestUpdate));
}

/** Story: Keep control of my request for an introduction / A newly available candidate can take the waiting search to review (spec/memberRequestJourney.md) @throws {never} */
//@ pure
export function sometimesRetriesExistingRequest(s: MemberRequestJourney): boolean {
  return s.request === "PendingReview" && s.requestCount === 1 && s.attempts === 2;
}

/** Story: Keep control of my request for an introduction / Withdrawal clears a waiting review and remains closed after restart (spec/memberRequestJourney.md) @throws {never} */
//@ pure
export function canTextWithdrawal(s: MemberRequestJourney): boolean {
  return true;
}

/** Story: Keep control of my request for an introduction / Withdrawal clears a waiting review and remains closed after restart (spec/memberRequestJourney.md) @throws {never} */
//@ pure
export function textWithdrawal(s: MemberRequestJourney): RequestUpdate {
  //@ ensures (inv(s) && canTextWithdrawal(s)) ==> stepNoParticipantContactedBeforeReview(s, \result.state, \result.out)
  //@ ensures (inv(s) && canTextWithdrawal(s)) ==> stepAWithdrawnRequestNeedsNewAsk(s, "textWithdrawal", \result.state)
  const local_0 = s.request === "PendingReview" ? "probing" : "none";
  const local_1 = memberRequest_memberRequestWithdrawable(true, s.request !== "NoRequest", true, s.request === "WithdrawnRequest", local_0);
  return { state: local_1 ? ({ ...s, request: "WithdrawnRequest" } as MemberRequestJourney) : s, out: s.request === "PendingReview" ? (["ReviewCleared"] as RequestEffect[]) : ([] as RequestEffect[]) };
}

/** Story: Keep control of my request for an introduction / Withdrawal clears a waiting review and remains closed after restart (spec/memberRequestJourney.md) @throws {never} */
//@ pure
export function canRestartJourney(s: MemberRequestJourney): boolean {
  return true;
}

/** Story: Keep control of my request for an introduction / Withdrawal clears a waiting review and remains closed after restart (spec/memberRequestJourney.md) @throws {never} */
//@ pure
export function restartJourney(s: MemberRequestJourney): RequestUpdate {
  //@ ensures (inv(s) && canRestartJourney(s)) ==> stepNoParticipantContactedBeforeReview(s, \result.state, \result.out)
  //@ ensures (inv(s) && canRestartJourney(s)) ==> stepAWithdrawnRequestNeedsNewAsk(s, "restartJourney", \result.state)
  return { state: s, out: ([] as RequestEffect[]) };
}

/** Story: Keep control of my request for an introduction / Withdrawal clears a waiting review and remains closed after restart (spec/memberRequestJourney.md) @throws {never} */
//@ pure
export function sometimesWithdrawsRequest(s: MemberRequestJourney): boolean {
  return s.request === "WithdrawnRequest";
}

/** Story: Keep control of my request for an introduction / Withdrawal clears a waiting review and remains closed after restart (spec/memberRequestJourney.md) @throws {never} */
//@ pure
export function sometimesWithdrawsAfterRetry(s: MemberRequestJourney): boolean {
  return s.request === "WithdrawnRequest" && s.attempts === 2;
}

/** Story: Keep control of my request for an introduction / Withdrawal clears a waiting review and remains closed after restart (spec/memberRequestJourney.md) @throws {never} */
//@ pure
export function sometimesReopensSearch(s: MemberRequestJourney): boolean {
  return s.requestCount > 1 && s.request === "PendingReview";
}

/** Story: Keep control of my request for an introduction / Withdrawal clears a waiting review and remains closed after restart (spec/memberRequestJourney.md) @throws {never} */
//@ pure
export function stepAWithdrawnRequestNeedsNewAsk(before: MemberRequestJourney, via: string, after: MemberRequestJourney): boolean {
  return !(before.request === "WithdrawnRequest" && after.request !== "WithdrawnRequest") || via === "textRequest";
}

function adapter_field_memberRequestJourney(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: MemberRequestJourney, event: Event): boolean {
  if (event.type === "textRequest") return canTextRequest(current);
  if (event.type === "candidateArrives") return canCandidateArrives(current);
  if (event.type === "textWithdrawal") return canTextWithdrawal(current);
  if (event.type === "restartJourney") return canRestartJourney(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged; the result holds the state and what the event output. @throws {never} */
//@ pure
export function step(current: MemberRequestJourney, event: Event): RequestUpdate {
  //@ requires inv(current)
  //@ ensures inv(\result.state)
  if (event.type === "textRequest") return canTextRequest(current) ? textRequest(current) : { state: current, out: ([] as RequestEffect[]) };
  if (event.type === "candidateArrives") return canCandidateArrives(current) ? candidateArrives(current) : { state: current, out: ([] as RequestEffect[]) };
  if (event.type === "textWithdrawal") return canTextWithdrawal(current) ? textWithdrawal(current) : { state: current, out: ([] as RequestEffect[]) };
  if (event.type === "restartJourney") return canRestartJourney(current) ? restartJourney(current) : { state: current, out: ([] as RequestEffect[]) };
  return { state: current, out: ([] as RequestEffect[]) };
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
    if (type === "textRequest") return { type: "textRequest" };
    if (type === "candidateArrives") return { type: "candidateArrives" };
    if (type === "textWithdrawal") return { type: "textWithdrawal" };
    if (type === "restartJourney") return { type: "restartJourney" };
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
export function parseState(x: unknown): MemberRequestJourney | undefined {
  try {
    const parse_MemberRequestJourney = (v: unknown): MemberRequestJourney | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 4) return undefined; const f0_r0 = adapter_field_memberRequestJourney(o0, "candidateAvailable"); const f0_v0 = typeof f0_r0 === "boolean" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_memberRequestJourney(o0, "request"); const f0_v1 = (f0_r1 === "NoRequest" || f0_r1 === "WaitingForCandidate" || f0_r1 === "PendingReview" || f0_r1 === "WithdrawnRequest") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_memberRequestJourney(o0, "requestCount"); const f0_v2 = typeof f0_r2 === "number" && Number.isSafeInteger(f0_r2) ? f0_r2 + 0 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_memberRequestJourney(o0, "attempts"); const f0_v3 = typeof f0_r3 === "number" && Number.isSafeInteger(f0_r3) ? f0_r3 + 0 : undefined; if (f0_v3 === undefined) return undefined; return { candidateAvailable: f0_v0, request: f0_v1, requestCount: f0_v2, attempts: f0_v3 }; };
    const parsed: MemberRequestJourney | undefined = parse_MemberRequestJourney(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): MemberRequestJourney {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_memberRequestJourney(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}
