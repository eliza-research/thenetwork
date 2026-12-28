// GENERATED from spec/careerCapacity.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Reserve one opening for each candidate still in the hiring flow / Only live or successful introductions occupy an opening (spec/careerCapacity.md) */
export type LedgerPhase = "Collecting" | "Published";
/** Story: Reserve one opening for each candidate still in the hiring flow / Only live or successful introductions occupy an opening (spec/careerCapacity.md) */
export interface SeatLedger { phase: LedgerPhase; occupied: /* set */ string[] }

/** One variant per transition in the spec. */
export type Event =
  | { type: "observeCandidate"; candidate: string; occupies: boolean }
  | { type: "publishLedger" };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/careerCapacity.md","transitions":{"observeCandidate":"Story: Reserve one opening for each candidate still in the hiring flow / Only live or successful introductions occupy an opening","publishLedger":"Story: Reserve one opening for each candidate still in the hiring flow / Only live or successful introductions occupy an opening"},"guards":{"observeCandidate":"Story: Reserve one opening for each candidate still in the hiring flow / Only live or successful introductions occupy an opening","publishLedger":"Story: Reserve one opening for each candidate still in the hiring flow / Only live or successful introductions occupy an opening"},"schemas":{"LedgerPhase":"Story: Reserve one opening for each candidate still in the hiring flow / Only live or successful introductions occupy an opening","SeatLedger":"Story: Reserve one opening for each candidate still in the hiring flow / Only live or successful introductions occupy an opening"}};

/** Story: Reserve one opening for each candidate still in the hiring flow / Only live or successful introductions occupy an opening (spec/careerCapacity.md) */
export const initial: SeatLedger = { phase: "Collecting", occupied: ([] as string[]) };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: SeatLedger): boolean {
  return true;
}

/** Story: Reserve one opening for each candidate still in the hiring flow / Only live or successful introductions occupy an opening (spec/careerCapacity.md) @throws {never} */
//@ pure
export function bookedRecordOccupies(disposition: string): boolean {
  return disposition === "accepted" || disposition === "completed";
}

/** Story: Reserve one opening for each candidate still in the hiring flow / Only live or successful introductions occupy an opening (spec/careerCapacity.md) @throws {never} */
//@ pure
export function interactionOccupies(disposition: string): boolean {
  return disposition === "pending" || bookedRecordOccupies(disposition);
}

/** Story: Reserve one opening for each candidate still in the hiring flow / Only live or successful introductions occupy an opening (spec/careerCapacity.md) @throws {never} */
//@ pure
export function bookedOccupies(hasMeeting: boolean, closed: boolean): boolean {
  return hasMeeting && !closed;
}

/** Story: Reserve one opening for each candidate still in the hiring flow / Only live or successful introductions occupy an opening (spec/careerCapacity.md) @throws {never} */
//@ pure
export function bookedNeedsSyntheticAcceptance(hasMeeting: boolean, closed: boolean, hasFeedback: boolean): boolean {
  return bookedOccupies(hasMeeting, closed) && !hasFeedback;
}

/** Story: Reserve one opening for each candidate still in the hiring flow / Only live or successful introductions occupy an opening (spec/careerCapacity.md) @throws {never} */
//@ pure
export function lawFeedbackReplacesSyntheticAcceptance(hasMeeting: boolean, closed: boolean): boolean {
  //@ ensures \result === true
  return !bookedNeedsSyntheticAcceptance(hasMeeting, closed, true);
}

/** Story: Reserve one opening for each candidate still in the hiring flow / Only live or successful introductions occupy an opening (spec/careerCapacity.md) @throws {never} */
//@ pure
export function seatRecordOccupies(openOpportunity: boolean, disposition: string): boolean {
  return openOpportunity || interactionOccupies(disposition);
}

/** Story: Reserve one opening for each candidate still in the hiring flow / Only live or successful introductions occupy an opening (spec/careerCapacity.md) @throws {never} */
//@ pure
export function lawOpenOpportunityOccupies(disposition: string): boolean {
  //@ ensures \result === true
  return seatRecordOccupies(true, disposition);
}

/** Story: Reserve one opening for each candidate still in the hiring flow / Only live or successful introductions occupy an opening (spec/careerCapacity.md) @throws {never} */
//@ pure
export function lawEndedInteractionFreesOpening(openOpportunity: boolean): boolean {
  //@ ensures \result === true
  return seatRecordOccupies(openOpportunity, "declined") === openOpportunity;
}

/** Story: Reserve one opening for each candidate still in the hiring flow / Only live or successful introductions occupy an opening (spec/careerCapacity.md) @throws {never} */
//@ pure
export function lawMissedInterviewDoesNotFillOpening(openOpportunity: boolean): boolean {
  //@ ensures \result === true
  return !bookedRecordOccupies("no_show") && seatRecordOccupies(openOpportunity, "no_show") === openOpportunity;
}

/** Story: Reserve one opening for each candidate still in the hiring flow / Only live or successful introductions occupy an opening (spec/careerCapacity.md) @throws {never} */
//@ pure
export function lawPendingReviewDoesNotFillOpening(openOpportunity: boolean): boolean {
  //@ ensures \result === true
  return !bookedRecordOccupies("pending") && seatRecordOccupies(openOpportunity, "pending");
}

/** Story: Reserve one opening for each candidate still in the hiring flow / Only live or successful introductions occupy an opening (spec/careerCapacity.md) @throws {never} */
//@ pure
export function canObserveCandidate(l: SeatLedger, candidate: string, occupies: boolean): boolean {
  return l.phase === "Collecting" && occupies && !l.occupied.includes(candidate);
}

/** Story: Reserve one opening for each candidate still in the hiring flow / Only live or successful introductions occupy an opening (spec/careerCapacity.md) @throws {never} */
//@ pure
export function observeCandidate(l: SeatLedger, candidate: string, occupies: boolean): SeatLedger {
  //@ ensures (inv(l) && canObserveCandidate(l, candidate, occupies)) ==> stepPublishedOccupancyStaysFixed(l, \result)
  return { ...l, occupied: union0_careerCapacity(l.occupied, ([candidate] as string[])) };
}

/** Story: Reserve one opening for each candidate still in the hiring flow / Only live or successful introductions occupy an opening (spec/careerCapacity.md) @throws {never} */
//@ pure
export function canPublishLedger(l: SeatLedger): boolean {
  return l.phase === "Collecting";
}

/** Story: Reserve one opening for each candidate still in the hiring flow / Only live or successful introductions occupy an opening (spec/careerCapacity.md) @throws {never} */
//@ pure
export function publishLedger(l: SeatLedger): SeatLedger {
  //@ ensures (inv(l) && canPublishLedger(l)) ==> stepPublishedOccupancyStaysFixed(l, \result)
  return { ...l, phase: "Published" };
}

/** Story: Reserve one opening for each candidate still in the hiring flow / Only live or successful introductions occupy an opening (spec/careerCapacity.md) @throws {never} */
//@ pure
export function stepPublishedOccupancyStaysFixed(before: SeatLedger, after: SeatLedger): boolean {
  return !(before.phase === "Published") || (after.phase === "Published" && before.occupied.length === after.occupied.length);
}

/** Story: Reserve one opening for each candidate still in the hiring flow / Only live or successful introductions occupy an opening (spec/careerCapacity.md) @throws {never} */
//@ pure
export function sometimesPublishedWithCandidate(l: SeatLedger): boolean {
  return l.phase === "Published" && l.occupied.length > 0;
}

/** Story: Reserve one opening for each candidate still in the hiring flow / Record the time both sides accept a job introduction (spec/careerCapacity.md) @throws {never} */
//@ pure
export function careerAcceptedHistoryAt(acceptedAt: number, legacyReceiptAt: number, interviewAt: number): number {
  return acceptedAt >= 0 ? acceptedAt : (legacyReceiptAt >= 0 && legacyReceiptAt < interviewAt ? legacyReceiptAt : interviewAt);
}

/** Story: Reserve one opening for each candidate still in the hiring flow / Record the time both sides accept a job introduction (spec/careerCapacity.md) @throws {never} */
//@ pure
export function lawCareerAcceptanceHistoryKeepsRecordedTime(acceptedAt: number, legacyReceiptAt: number, interviewAt: number): boolean {
  //@ ensures \result === true
  return !(acceptedAt >= 0) || careerAcceptedHistoryAt(acceptedAt, legacyReceiptAt, interviewAt) === acceptedAt;
}

/** Story: Reserve one opening for each candidate still in the hiring flow / Interview feedback keeps the application's recorded answers (spec/careerCapacity.md) @throws {never} */
//@ pure
export function careerFeedbackRetainsAcceptance(interviewDone: boolean, matchingRoster: boolean, ownFeedback: boolean): boolean {
  return interviewDone && matchingRoster && ownFeedback;
}

/** Story: Reserve one opening for each candidate still in the hiring flow / Interview feedback keeps the application's recorded answers (spec/careerCapacity.md) @throws {never} */
//@ pure
export function careerApplicationAnswered(acceptedAt: number, now: number, candidateAccepted: boolean, employerAnswered: boolean): boolean {
  return (acceptedAt >= 0 && acceptedAt <= now) || (candidateAccepted && employerAnswered);
}

/** Story: Reserve one opening for each candidate still in the hiring flow / Interview feedback keeps the application's recorded answers (spec/careerCapacity.md) @throws {never} */
//@ pure
export function lawUnboundCareerFeedbackKeepsNoAcceptance(interviewDone: boolean, matchingRoster: boolean): boolean {
  //@ ensures \result === true
  return !careerFeedbackRetainsAcceptance(interviewDone, matchingRoster, false);
}

/** Story: Reserve one opening for each candidate still in the hiring flow / Interview feedback keeps the application's recorded answers (spec/careerCapacity.md) @throws {never} */
//@ pure
export function lawCareerAcceptanceIsVisibleAtItsRecordedTime(acceptedAt: number, now: number): boolean {
  //@ ensures \result === true
  return careerApplicationAnswered(acceptedAt, now, false, false) === (acceptedAt >= 0 && now >= acceptedAt);
}

/** Story: Reserve one opening for each candidate still in the hiring flow / The next slate stays within remaining openings (spec/careerCapacity.md) @throws {never} */
//@ pure
export function remainingOpenings(posted: number, occupied: number): number {
  return exact_careerCapacity(posted - occupied) < 0 ? 0 : exact_careerCapacity(posted - occupied);
}

/** Story: Reserve one opening for each candidate still in the hiring flow / The next slate stays within remaining openings (spec/careerCapacity.md) @throws {never} */
//@ pure
export function capSlate(planned: number, remaining: number): number {
  const local_0 = remaining < 0 ? 0 : remaining;
  return planned < local_0 ? planned : local_0;
}

/** Story: Reserve one opening for each candidate still in the hiring flow / The next slate stays within remaining openings (spec/careerCapacity.md) @throws {never} */
//@ pure
export function bookedCapacityReached(posted: number, occupied: number): boolean {
  return occupied >= posted;
}

/** Story: Reserve one opening for each candidate still in the hiring flow / The next slate stays within remaining openings (spec/careerCapacity.md) @throws {never} */
//@ pure
export function closeUnbookedItems(postingClosed: boolean, posted: number, occupied: number): boolean {
  return postingClosed || bookedCapacityReached(posted, occupied);
}

/** Story: Reserve one opening for each candidate still in the hiring flow / The next slate stays within remaining openings (spec/careerCapacity.md) @throws {never} */
//@ pure
export function lawClosedPostingClosesUnbookedItems(posted: number, occupied: number): boolean {
  //@ ensures \result === true
  return closeUnbookedItems(true, posted, occupied);
}

/** Story: Reserve one opening for each candidate still in the hiring flow / The next slate stays within remaining openings (spec/careerCapacity.md) @throws {never} */
//@ pure
export function lawRemainingNeverNegative(posted: number, occupied: number): boolean {
  //@ ensures \result === true
  return remainingOpenings(posted, occupied) >= 0;
}

/** Story: Reserve one opening for each candidate still in the hiring flow / The next slate stays within remaining openings (spec/careerCapacity.md) @throws {never} */
//@ pure
export function lawSlateRespectsRemaining(planned: number, remaining: number): boolean {
  //@ ensures \result === true
  return !(remaining >= 0) || capSlate(planned, remaining) <= remaining;
}

/** Story: Reserve one opening for each candidate still in the hiring flow / Trusted postings can use their opening slate (spec/careerCapacity.md) @throws {never} */
//@ pure
export function normalJobSeatUsesOpenBudget(participation: string): boolean {
  return participation === "normal";
}

/** Story: Reserve one opening for each candidate still in the hiring flow / Trusted postings can use their opening slate (spec/careerCapacity.md) @throws {never} */
//@ pure
export function careerProbationRemaining(limit: number, sent: number, reserved: number): number {
  return remainingOpenings(limit, exact_careerCapacity(sent + reserved));
}

/** Story: Reserve one opening for each candidate still in the hiring flow / Trusted postings can use their opening slate (spec/careerCapacity.md) @throws {never} */
//@ pure
export function lawCareerJobSeatKeepsOtherBudgets(participation: string): boolean {
  //@ ensures \result === true
  return !(participation !== "normal") || !normalJobSeatUsesOpenBudget(participation);
}

/** Story: Reserve one opening for each candidate still in the hiring flow / Trusted postings can use their opening slate (spec/careerCapacity.md) @throws {never} */
//@ pure
export function lawCareerProbationCountsPriorAndReserved(limit: number, sent: number, reserved: number): boolean {
  //@ ensures \result === true
  return !(reserved >= 0 && exact_careerCapacity(sent + reserved) >= limit) || careerProbationRemaining(limit, sent, reserved) === 0;
}

function adapter_field_careerCapacity(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: SeatLedger, event: Event): boolean {
  if (event.type === "observeCandidate") return canObserveCandidate(current, event.candidate, event.occupies);
  if (event.type === "publishLedger") return canPublishLedger(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: SeatLedger, event: Event): SeatLedger {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "observeCandidate") return canObserveCandidate(current, event.candidate, event.occupies) ? observeCandidate(current, event.candidate, event.occupies) : current;
  if (event.type === "publishLedger") return canPublishLedger(current) ? publishLedger(current) : current;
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
    if (type === "observeCandidate") { const r0 = Object.hasOwn(raw, "candidate") ? raw["candidate"] : undefined; const p0 = typeof r0 === "string" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "occupies") ? raw["occupies"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "observeCandidate", candidate: p0, occupies: p1 }; }
    if (type === "publishLedger") return { type: "publishLedger" };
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
export function parseState(x: unknown): SeatLedger | undefined {
  try {
    const parse_SeatLedger = (v: unknown): SeatLedger | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 2) return undefined; const f0_r0 = adapter_field_careerCapacity(o0, "phase"); const f0_v0 = (f0_r0 === "Collecting" || f0_r0 === "Published") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_careerCapacity(o0, "occupied"); const f0_v1 = ((v1: unknown): string[] | undefined => { if (!Array.isArray(v1)) return undefined; const out1: string[] = new Array(v1.length); const seen1 = new Set<string>(); for (let i1 = 0; i1 < v1.length; i1++) { const r1 = adapter_field_careerCapacity(v1, i1); const item1 = typeof r1 === "string" ? r1 : undefined; if (item1 === undefined) return undefined; if (seen1.has(item1)) return undefined; seen1.add(item1); out1[i1] = item1; } return out1; })(f0_r1); if (f0_v1 === undefined) return undefined; return { phase: f0_v0, occupied: f0_v1 }; };
    const parsed: SeatLedger | undefined = parse_SeatLedger(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): SeatLedger {
  //@ ensures inv(\result)
  return initial;
}

/** Set union keeping elements unique without re-evaluating either operand. */
//@ pure
export function union0_careerCapacity(a: string[], b: string[]): string[] {
  return a.concat(b.filter((set_x: string) => !a.includes(set_x)));
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_careerCapacity(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}
