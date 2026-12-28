// GENERATED from spec/memberRequest.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Ask to meet someone and change my mind while the search is open / A repeat ask keeps the newest matching request (spec/memberRequest.md) */
export type MemberRequestPhase = "RequestStarting" | "RequestRepeated" | "RequestAdmitted" | "RequestOutOfScope" | "RequestQuietRepeat" | "RequestAlreadyProbing" | "RequestMatchingPaused" | "CheckingImmediateRetry" | "RequestOnHold" | "RequestMemberBusy" | "CheckingScheduledMember" | "RequestDeferred" | "RequestSearching" | "RequestAwaitingReview" | "RequestWithoutCandidate" | "RequestWithdrawn" | "RequestKept";
/** Story: Ask to meet someone and change my mind while the search is open / A repeat ask keeps the newest matching request (spec/memberRequest.md) */
export interface MemberRequestFlow { phase: MemberRequestPhase }

/** One variant per transition in the spec. */
export type Event =
  | { type: "checkRequestAdmission"; repeat: boolean; categoryAllowed: boolean }
  | { type: "routeRepeatedRequest"; quiet: boolean; probing: boolean; matching: boolean }
  | { type: "routeNewRequest"; matching: boolean; eligible: boolean; busy: boolean }
  | { type: "applyRequestWithdrawal"; matched: boolean }
  | { type: "routeImmediateRequestRetry"; ready: boolean }
  | { type: "considerScheduledRequestRetry"; due: boolean }
  | { type: "routeScheduledRequestRetry"; eligible: boolean; busy: boolean }
  | { type: "readRequestCandidates"; anyCandidate: boolean };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/memberRequest.md","transitions":{"checkRequestAdmission":"Story: Ask to meet someone and change my mind while the search is open / A repeat ask keeps the newest matching request","routeRepeatedRequest":"Story: Ask to meet someone and change my mind while the search is open / A repeat ask keeps the newest matching request","routeNewRequest":"Story: Ask to meet someone and change my mind while the search is open / A repeat ask keeps the newest matching request","applyRequestWithdrawal":"Story: Ask to meet someone and change my mind while the search is open / Only the member's pending request for a withdrawn desire closes","routeImmediateRequestRetry":"Story: Ask to meet someone and change my mind while the search is open / A standing request waits for its next search window","considerScheduledRequestRetry":"Story: Ask to meet someone and change my mind while the search is open / A standing request waits for its next search window","routeScheduledRequestRetry":"Story: Ask to meet someone and change my mind while the search is open / A standing request waits for its next search window","readRequestCandidates":"Story: Ask to meet someone and change my mind while the search is open / A candidate proceeds to review with prior interest only when appropriate"},"guards":{"checkRequestAdmission":"Story: Ask to meet someone and change my mind while the search is open / A repeat ask keeps the newest matching request","routeRepeatedRequest":"Story: Ask to meet someone and change my mind while the search is open / A repeat ask keeps the newest matching request","routeNewRequest":"Story: Ask to meet someone and change my mind while the search is open / A repeat ask keeps the newest matching request","applyRequestWithdrawal":"Story: Ask to meet someone and change my mind while the search is open / Only the member's pending request for a withdrawn desire closes","routeImmediateRequestRetry":"Story: Ask to meet someone and change my mind while the search is open / A standing request waits for its next search window","considerScheduledRequestRetry":"Story: Ask to meet someone and change my mind while the search is open / A standing request waits for its next search window","routeScheduledRequestRetry":"Story: Ask to meet someone and change my mind while the search is open / A standing request waits for its next search window","readRequestCandidates":"Story: Ask to meet someone and change my mind while the search is open / A candidate proceeds to review with prior interest only when appropriate"},"schemas":{"MemberRequestPhase":"Story: Ask to meet someone and change my mind while the search is open / A repeat ask keeps the newest matching request","MemberRequestFlow":"Story: Ask to meet someone and change my mind while the search is open / A repeat ask keeps the newest matching request"}};

/** Story: Ask to meet someone and change my mind while the search is open / A repeat ask keeps the newest matching request (spec/memberRequest.md) */
export const initial: MemberRequestFlow = { phase: "RequestStarting" };
/** Story: Ask to meet someone and change my mind while the search is open / A standing request waits for its next search window (spec/memberRequest.md) */
export const immediateRetryMs: number = 3600000;
/** Story: Ask to meet someone and change my mind while the search is open / A standing request waits for its next search window (spec/memberRequest.md) */
export const scheduledRetryMs: number = 72000000;
/** Story: Ask to meet someone and change my mind while the search is open / A standing request waits for its next search window (spec/memberRequest.md) */
export const requesterConfirmCooldownMs: number = 259200000;
/** Story: Ask to meet someone and change my mind while the search is open / A standing request waits for its next search window (spec/memberRequest.md) */
export const scheduledRequestLifetimeMs: number = 604800000;

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: MemberRequestFlow): boolean {
  return true;
}

/** Story: Ask to meet someone and change my mind while the search is open / A direct request can interrupt the initial interview (spec/memberRequest.md) @throws {never} */
//@ pure
export function learnDuringRequestIntake(interviewPending: boolean, initialOnboarding: boolean, directRequest: boolean): boolean {
  return interviewPending && initialOnboarding && !directRequest;
}

/** Story: Ask to meet someone and change my mind while the search is open / A direct request can interrupt the initial interview (spec/memberRequest.md) @throws {never} */
//@ pure
export function lawDirectRequestPassesInterview(interviewPending: boolean, initialOnboarding: boolean): boolean {
  //@ ensures \result === true
  return !learnDuringRequestIntake(interviewPending, initialOnboarding, true);
}

/** Story: Ask to meet someone and change my mind while the search is open / A repeat ask keeps the newest matching request (spec/memberRequest.md) @throws {never} */
//@ pure
export function sameStandingRequest(sameMember: boolean, people: boolean, sameWant: boolean, withdrawn: boolean, closed: boolean, status: string): boolean {
  return sameMember && people && sameWant && !withdrawn && !closed && status !== "booked" && status !== "fulfilled";
}

/** Story: Ask to meet someone and change my mind while the search is open / A repeat ask keeps the newest matching request (spec/memberRequest.md) @throws {never} */
//@ pure
export function requestInReuseWindow(probing: boolean, age: number, interval: number): boolean {
  return probing || age < interval;
}

/** Story: Ask to meet someone and change my mind while the search is open / A repeat ask keeps the newest matching request (spec/memberRequest.md) @throws {never} */
//@ pure
export function canCheckRequestAdmission(flow: MemberRequestFlow): boolean {
  return flow.phase === "RequestStarting";
}

/** Story: Ask to meet someone and change my mind while the search is open / A repeat ask keeps the newest matching request (spec/memberRequest.md) @throws {never} */
//@ pure
export function checkRequestAdmission(flow: MemberRequestFlow, repeat: boolean, categoryAllowed: boolean): MemberRequestFlow {
  //@ ensures (inv(flow) && canCheckRequestAdmission(flow)) ==> stepRequestReviewFollowsSearch(flow, "checkRequestAdmission", \result)
  return { phase: repeat ? "RequestRepeated" : (categoryAllowed ? "RequestAdmitted" : "RequestOutOfScope") };
}

/** Story: Ask to meet someone and change my mind while the search is open / A repeat ask keeps the newest matching request (spec/memberRequest.md) @throws {never} */
//@ pure
export function canRouteRepeatedRequest(flow: MemberRequestFlow): boolean {
  return flow.phase === "RequestRepeated";
}

/** Story: Ask to meet someone and change my mind while the search is open / A repeat ask keeps the newest matching request (spec/memberRequest.md) @throws {never} */
//@ pure
export function routeRepeatedRequest(flow: MemberRequestFlow, quiet: boolean, probing: boolean, matching: boolean): MemberRequestFlow {
  //@ ensures (inv(flow) && canRouteRepeatedRequest(flow)) ==> stepRequestReviewFollowsSearch(flow, "routeRepeatedRequest", \result)
  return { phase: quiet ? "RequestQuietRepeat" : (probing ? "RequestAlreadyProbing" : (!matching ? "RequestMatchingPaused" : "CheckingImmediateRetry")) };
}

/** Story: Ask to meet someone and change my mind while the search is open / A repeat ask keeps the newest matching request (spec/memberRequest.md) @throws {never} */
//@ pure
export function canRouteNewRequest(flow: MemberRequestFlow): boolean {
  return flow.phase === "RequestAdmitted";
}

/** Story: Ask to meet someone and change my mind while the search is open / A repeat ask keeps the newest matching request (spec/memberRequest.md) @throws {never} */
//@ pure
export function routeNewRequest(flow: MemberRequestFlow, matching: boolean, eligible: boolean, busy: boolean): MemberRequestFlow {
  //@ ensures (inv(flow) && canRouteNewRequest(flow)) ==> stepRequestReviewFollowsSearch(flow, "routeNewRequest", \result)
  return { phase: !matching ? "RequestMatchingPaused" : (!eligible ? "RequestOnHold" : (busy ? "RequestMemberBusy" : "RequestSearching")) };
}

/** Story: Ask to meet someone and change my mind while the search is open / Only the member's pending request for a withdrawn desire closes (spec/memberRequest.md) @throws {never} */
//@ pure
export function memberRequestWithdrawable(sameMember: boolean, people: boolean, desireMatches: boolean, withdrawn: boolean, status: string): boolean {
  return sameMember && people && desireMatches && !withdrawn && (status === "none" || status === "probing");
}

/** Story: Ask to meet someone and change my mind while the search is open / Only the member's pending request for a withdrawn desire closes (spec/memberRequest.md) @throws {never} */
//@ pure
export function withdrawnRequestKeepsOpportunity(stage: string): boolean {
  return stage === "review" || stage === "probing";
}

/** Story: Ask to meet someone and change my mind while the search is open / Only the member's pending request for a withdrawn desire closes (spec/memberRequest.md) @throws {never} */
//@ pure
export function requesterHearsOpportunityClose(withdrawn: boolean, requesterUnavailable: boolean, requesterSaidNo: boolean): boolean {
  return !withdrawn && !requesterUnavailable && !requesterSaidNo;
}

/** Story: Ask to meet someone and change my mind while the search is open / Only the member's pending request for a withdrawn desire closes (spec/memberRequest.md) @throws {never} */
//@ pure
export function lawWithdrawnRequestHearsNoClose(requesterUnavailable: boolean, requesterSaidNo: boolean): boolean {
  //@ ensures \result === true
  return !requesterHearsOpportunityClose(true, requesterUnavailable, requesterSaidNo);
}

/** Story: Ask to meet someone and change my mind while the search is open / Only the member's pending request for a withdrawn desire closes (spec/memberRequest.md) @throws {never} */
//@ pure
export function lawEndedOpportunityIsNotKept(stage: string): boolean {
  //@ ensures \result === true
  return !(stage === "scheduled" || stage === "closed") || !withdrawnRequestKeepsOpportunity(stage);
}

/** Story: Ask to meet someone and change my mind while the search is open / Only the member's pending request for a withdrawn desire closes (spec/memberRequest.md) @throws {never} */
//@ pure
export function canApplyRequestWithdrawal(flow: MemberRequestFlow): boolean {
  return flow.phase === "RequestStarting";
}

/** Story: Ask to meet someone and change my mind while the search is open / Only the member's pending request for a withdrawn desire closes (spec/memberRequest.md) @throws {never} */
//@ pure
export function applyRequestWithdrawal(flow: MemberRequestFlow, matched: boolean): MemberRequestFlow {
  //@ ensures (inv(flow) && canApplyRequestWithdrawal(flow)) ==> stepRequestReviewFollowsSearch(flow, "applyRequestWithdrawal", \result)
  return { phase: matched ? "RequestWithdrawn" : "RequestKept" };
}

/** Story: Ask to meet someone and change my mind while the search is open / A standing request waits for its next search window (spec/memberRequest.md) @throws {never} */
//@ pure
export function waitingMemberRequest(status: string, closed: boolean): boolean {
  return status === "none" && !closed;
}

/** Story: Ask to meet someone and change my mind while the search is open / A standing request waits for its next search window (spec/memberRequest.md) @throws {never} */
//@ pure
export function requesterConfirmationAllowsRetry(asked: boolean, elapsed: number): boolean {
  return !(asked && elapsed < requesterConfirmCooldownMs);
}

/** Story: Ask to meet someone and change my mind while the search is open / A standing request waits for its next search window (spec/memberRequest.md) @throws {never} */
//@ pure
export function immediateRequestRetryReady(attempted: boolean, attemptAge: number, asked: boolean, confirmAge: number): boolean {
  return (!attempted || attemptAge > immediateRetryMs) && requesterConfirmationAllowsRetry(asked, confirmAge);
}

/** Story: Ask to meet someone and change my mind while the search is open / A standing request waits for its next search window (spec/memberRequest.md) @throws {never} */
//@ pure
export function immediateRequestSearchAllowed(waiting: boolean, eligible: boolean, busy: boolean, attempted: boolean, attemptAge: number, asked: boolean, confirmAge: number): boolean {
  return waiting && eligible && !busy && immediateRequestRetryReady(attempted, attemptAge, asked, confirmAge);
}

/** Story: Ask to meet someone and change my mind while the search is open / A standing request waits for its next search window (spec/memberRequest.md) @throws {never} */
//@ pure
export function lawImmediateRetryNeedsEligibleWaitingMember(waiting: boolean, eligible: boolean, busy: boolean, attempted: boolean, attemptAge: number, asked: boolean, confirmAge: number): boolean {
  //@ ensures \result === true
  return !immediateRequestSearchAllowed(waiting, eligible, busy, attempted, attemptAge, asked, confirmAge) || (waiting && eligible && !busy);
}

/** Story: Ask to meet someone and change my mind while the search is open / A standing request waits for its next search window (spec/memberRequest.md) @throws {never} */
//@ pure
export function scheduledRequestRetryReady(people: boolean, waiting: boolean, age: number, attempted: boolean, attemptAge: number, asked: boolean, confirmAge: number): boolean {
  return people && waiting && !(age > scheduledRequestLifetimeMs) && !(attempted && attemptAge < scheduledRetryMs) && requesterConfirmationAllowsRetry(asked, confirmAge);
}

/** Story: Ask to meet someone and change my mind while the search is open / A standing request waits for its next search window (spec/memberRequest.md) @throws {never} */
//@ pure
export function canRouteImmediateRequestRetry(flow: MemberRequestFlow): boolean {
  return flow.phase === "CheckingImmediateRetry";
}

/** Story: Ask to meet someone and change my mind while the search is open / A standing request waits for its next search window (spec/memberRequest.md) @throws {never} */
//@ pure
export function routeImmediateRequestRetry(flow: MemberRequestFlow, ready: boolean): MemberRequestFlow {
  //@ ensures (inv(flow) && canRouteImmediateRequestRetry(flow)) ==> stepRequestReviewFollowsSearch(flow, "routeImmediateRequestRetry", \result)
  return { phase: ready ? "RequestSearching" : "RequestDeferred" };
}

/** Story: Ask to meet someone and change my mind while the search is open / A standing request waits for its next search window (spec/memberRequest.md) @throws {never} */
//@ pure
export function canConsiderScheduledRequestRetry(flow: MemberRequestFlow): boolean {
  return flow.phase === "RequestStarting";
}

/** Story: Ask to meet someone and change my mind while the search is open / A standing request waits for its next search window (spec/memberRequest.md) @throws {never} */
//@ pure
export function considerScheduledRequestRetry(flow: MemberRequestFlow, due: boolean): MemberRequestFlow {
  //@ ensures (inv(flow) && canConsiderScheduledRequestRetry(flow)) ==> stepRequestReviewFollowsSearch(flow, "considerScheduledRequestRetry", \result)
  return { phase: due ? "CheckingScheduledMember" : "RequestDeferred" };
}

/** Story: Ask to meet someone and change my mind while the search is open / A standing request waits for its next search window (spec/memberRequest.md) @throws {never} */
//@ pure
export function canRouteScheduledRequestRetry(flow: MemberRequestFlow): boolean {
  return flow.phase === "CheckingScheduledMember";
}

/** Story: Ask to meet someone and change my mind while the search is open / A standing request waits for its next search window (spec/memberRequest.md) @throws {never} */
//@ pure
export function routeScheduledRequestRetry(flow: MemberRequestFlow, eligible: boolean, busy: boolean): MemberRequestFlow {
  //@ ensures (inv(flow) && canRouteScheduledRequestRetry(flow)) ==> stepRequestReviewFollowsSearch(flow, "routeScheduledRequestRetry", \result)
  return { phase: eligible && !busy ? "RequestSearching" : "RequestDeferred" };
}

/** Story: Ask to meet someone and change my mind while the search is open / A candidate proceeds to review with prior interest only when appropriate (spec/memberRequest.md) @throws {never} */
//@ pure
export function requestDesireWithdrawn(closedIntent: boolean, activeIntent: boolean): boolean {
  return closedIntent && !activeIntent;
}

/** Story: Ask to meet someone and change my mind while the search is open / A candidate proceeds to review with prior interest only when appropriate (spec/memberRequest.md) @throws {never} */
//@ pure
export function primeMemberRequest(withdrawnIntent: boolean, strongFit: boolean, selective: boolean): boolean {
  return !withdrawnIntent && (strongFit || !selective);
}

/** Story: Ask to meet someone and change my mind while the search is open / A candidate proceeds to review with prior interest only when appropriate (spec/memberRequest.md) @throws {never} */
//@ pure
export function canReadRequestCandidates(flow: MemberRequestFlow): boolean {
  return flow.phase === "RequestSearching";
}

/** Story: Ask to meet someone and change my mind while the search is open / A candidate proceeds to review with prior interest only when appropriate (spec/memberRequest.md) @throws {never} */
//@ pure
export function readRequestCandidates(flow: MemberRequestFlow, anyCandidate: boolean): MemberRequestFlow {
  //@ ensures (inv(flow) && canReadRequestCandidates(flow)) ==> stepRequestReviewFollowsSearch(flow, "readRequestCandidates", \result)
  return { phase: anyCandidate ? "RequestAwaitingReview" : "RequestWithoutCandidate" };
}

/** Story: Ask to meet someone and change my mind while the search is open / A candidate proceeds to review with prior interest only when appropriate (spec/memberRequest.md) @throws {never} */
//@ pure
export function lawWithdrawalPreventsRequestPriming(strongFit: boolean, selective: boolean): boolean {
  //@ ensures \result === true
  return !primeMemberRequest(true, strongFit, selective);
}

/** Story: Ask to meet someone and change my mind while the search is open / A candidate proceeds to review with prior interest only when appropriate (spec/memberRequest.md) @throws {never} */
//@ pure
export function stepRequestReviewFollowsSearch(before: MemberRequestFlow, via: string, after: MemberRequestFlow): boolean {
  return !(after.phase === "RequestAwaitingReview") || (before.phase === "RequestSearching" && via === "readRequestCandidates");
}

/** Story: Ask to meet someone and change my mind while the search is open / A candidate proceeds to review with prior interest only when appropriate (spec/memberRequest.md) @throws {never} */
//@ pure
export function sometimesReviewsMemberRequest(flow: MemberRequestFlow): boolean {
  return flow.phase === "RequestAwaitingReview";
}

/** Story: Ask to meet someone and change my mind while the search is open / A candidate proceeds to review with prior interest only when appropriate (spec/memberRequest.md) @throws {never} */
//@ pure
export function sometimesFindsNoRequestCandidate(flow: MemberRequestFlow): boolean {
  return flow.phase === "RequestWithoutCandidate";
}

/** Story: Ask to meet someone and change my mind while the search is open / A candidate proceeds to review with prior interest only when appropriate (spec/memberRequest.md) @throws {never} */
//@ pure
export function sometimesWithdrawsMemberRequest(flow: MemberRequestFlow): boolean {
  return flow.phase === "RequestWithdrawn";
}

function adapter_field_memberRequest(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: MemberRequestFlow, event: Event): boolean {
  if (event.type === "checkRequestAdmission") return canCheckRequestAdmission(current);
  if (event.type === "routeRepeatedRequest") return canRouteRepeatedRequest(current);
  if (event.type === "routeNewRequest") return canRouteNewRequest(current);
  if (event.type === "applyRequestWithdrawal") return canApplyRequestWithdrawal(current);
  if (event.type === "routeImmediateRequestRetry") return canRouteImmediateRequestRetry(current);
  if (event.type === "considerScheduledRequestRetry") return canConsiderScheduledRequestRetry(current);
  if (event.type === "routeScheduledRequestRetry") return canRouteScheduledRequestRetry(current);
  if (event.type === "readRequestCandidates") return canReadRequestCandidates(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: MemberRequestFlow, event: Event): MemberRequestFlow {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "checkRequestAdmission") return canCheckRequestAdmission(current) ? checkRequestAdmission(current, event.repeat, event.categoryAllowed) : current;
  if (event.type === "routeRepeatedRequest") return canRouteRepeatedRequest(current) ? routeRepeatedRequest(current, event.quiet, event.probing, event.matching) : current;
  if (event.type === "routeNewRequest") return canRouteNewRequest(current) ? routeNewRequest(current, event.matching, event.eligible, event.busy) : current;
  if (event.type === "applyRequestWithdrawal") return canApplyRequestWithdrawal(current) ? applyRequestWithdrawal(current, event.matched) : current;
  if (event.type === "routeImmediateRequestRetry") return canRouteImmediateRequestRetry(current) ? routeImmediateRequestRetry(current, event.ready) : current;
  if (event.type === "considerScheduledRequestRetry") return canConsiderScheduledRequestRetry(current) ? considerScheduledRequestRetry(current, event.due) : current;
  if (event.type === "routeScheduledRequestRetry") return canRouteScheduledRequestRetry(current) ? routeScheduledRequestRetry(current, event.eligible, event.busy) : current;
  if (event.type === "readRequestCandidates") return canReadRequestCandidates(current) ? readRequestCandidates(current, event.anyCandidate) : current;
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
    if (type === "checkRequestAdmission") { const r0 = Object.hasOwn(raw, "repeat") ? raw["repeat"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "categoryAllowed") ? raw["categoryAllowed"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "checkRequestAdmission", repeat: p0, categoryAllowed: p1 }; }
    if (type === "routeRepeatedRequest") { const r0 = Object.hasOwn(raw, "quiet") ? raw["quiet"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "probing") ? raw["probing"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "matching") ? raw["matching"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "routeRepeatedRequest", quiet: p0, probing: p1, matching: p2 }; }
    if (type === "routeNewRequest") { const r0 = Object.hasOwn(raw, "matching") ? raw["matching"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "eligible") ? raw["eligible"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "busy") ? raw["busy"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "routeNewRequest", matching: p0, eligible: p1, busy: p2 }; }
    if (type === "applyRequestWithdrawal") { const r0 = Object.hasOwn(raw, "matched") ? raw["matched"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "applyRequestWithdrawal", matched: p0 }; }
    if (type === "routeImmediateRequestRetry") { const r0 = Object.hasOwn(raw, "ready") ? raw["ready"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "routeImmediateRequestRetry", ready: p0 }; }
    if (type === "considerScheduledRequestRetry") { const r0 = Object.hasOwn(raw, "due") ? raw["due"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "considerScheduledRequestRetry", due: p0 }; }
    if (type === "routeScheduledRequestRetry") { const r0 = Object.hasOwn(raw, "eligible") ? raw["eligible"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "busy") ? raw["busy"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "routeScheduledRequestRetry", eligible: p0, busy: p1 }; }
    if (type === "readRequestCandidates") { const r0 = Object.hasOwn(raw, "anyCandidate") ? raw["anyCandidate"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "readRequestCandidates", anyCandidate: p0 }; }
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
export function parseState(x: unknown): MemberRequestFlow | undefined {
  try {
    const parse_MemberRequestFlow = (v: unknown): MemberRequestFlow | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 1) return undefined; const f0_r0 = adapter_field_memberRequest(o0, "phase"); const f0_v0 = (f0_r0 === "RequestStarting" || f0_r0 === "RequestRepeated" || f0_r0 === "RequestAdmitted" || f0_r0 === "RequestOutOfScope" || f0_r0 === "RequestQuietRepeat" || f0_r0 === "RequestAlreadyProbing" || f0_r0 === "RequestMatchingPaused" || f0_r0 === "CheckingImmediateRetry" || f0_r0 === "RequestOnHold" || f0_r0 === "RequestMemberBusy" || f0_r0 === "CheckingScheduledMember" || f0_r0 === "RequestDeferred" || f0_r0 === "RequestSearching" || f0_r0 === "RequestAwaitingReview" || f0_r0 === "RequestWithoutCandidate" || f0_r0 === "RequestWithdrawn" || f0_r0 === "RequestKept") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; return { phase: f0_v0 }; };
    const parsed: MemberRequestFlow | undefined = parse_MemberRequestFlow(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): MemberRequestFlow {
  //@ ensures inv(\result)
  return initial;
}
