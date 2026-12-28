// GENERATED from spec/friendshipWeek.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Find time with familiar people or meet someone nearby / Crew sessions, offers, repeats, new plans, and partners run in order (spec/friendshipWeek.md) */
export type WeekPhase = "CrewSessions" | "CrewOffers" | "RepeatPlans" | "NewPlans" | "PartnerIntros" | "WeekComplete";
/** Story: Find time with familiar people or meet someone nearby / Crew sessions, offers, repeats, new plans, and partners run in order (spec/friendshipWeek.md) */
export interface FriendshipRun { phase: WeekPhase; spreadNew: boolean; recurring: Record<string, boolean>; newUsed: Record<string, boolean>; newInvited: Record<string, boolean>; partnerCounts: Record<string, number> }
/** Story: Find time with familiar people or meet someone nearby / Recurring plans reserve places for later passes (spec/friendshipWeek.md) */
export type RecurringKind = "Session" | "Offer" | "Repeat";
/** Story: Find time with familiar people or meet someone nearby / Activity partner reservations use a separate per-member allowance (spec/friendshipWeek.md) */
export interface PartnerPair { first: string; second: string }

/** One variant per transition in the spec. */
export type Event =
  | { type: "beginCrewOffers" }
  | { type: "beginRepeats" }
  | { type: "beginNewPlans"; spreadNew: boolean }
  | { type: "beginPartners" }
  | { type: "finishWeek" }
  | { type: "reserveRecurring"; kind: RecurringKind; members: string[] }
  | { type: "reserveNewPlan"; invited: string[]; alternates: string[]; reserveAlternates: boolean }
  | { type: "reservePartner"; pair: PartnerPair; limit: number };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/friendshipWeek.md","transitions":{"beginCrewOffers":"Story: Find time with familiar people or meet someone nearby / Crew sessions, offers, repeats, new plans, and partners run in order","beginRepeats":"Story: Find time with familiar people or meet someone nearby / Crew sessions, offers, repeats, new plans, and partners run in order","beginNewPlans":"Story: Find time with familiar people or meet someone nearby / Crew sessions, offers, repeats, new plans, and partners run in order","beginPartners":"Story: Find time with familiar people or meet someone nearby / Crew sessions, offers, repeats, new plans, and partners run in order","finishWeek":"Story: Find time with familiar people or meet someone nearby / Crew sessions, offers, repeats, new plans, and partners run in order","reserveRecurring":"Story: Find time with familiar people or meet someone nearby / Recurring plans reserve places for later passes","reserveNewPlan":"Story: Find time with familiar people or meet someone nearby / New plans reserve each invitee once","reservePartner":"Story: Find time with familiar people or meet someone nearby / Activity partner reservations use a separate per-member allowance"},"guards":{"beginCrewOffers":"Story: Find time with familiar people or meet someone nearby / Crew sessions, offers, repeats, new plans, and partners run in order","beginRepeats":"Story: Find time with familiar people or meet someone nearby / Crew sessions, offers, repeats, new plans, and partners run in order","beginNewPlans":"Story: Find time with familiar people or meet someone nearby / Crew sessions, offers, repeats, new plans, and partners run in order","beginPartners":"Story: Find time with familiar people or meet someone nearby / Crew sessions, offers, repeats, new plans, and partners run in order","finishWeek":"Story: Find time with familiar people or meet someone nearby / Crew sessions, offers, repeats, new plans, and partners run in order","reserveRecurring":"Story: Find time with familiar people or meet someone nearby / Recurring plans reserve places for later passes","reserveNewPlan":"Story: Find time with familiar people or meet someone nearby / New plans reserve each invitee once","reservePartner":"Story: Find time with familiar people or meet someone nearby / Activity partner reservations use a separate per-member allowance"},"schemas":{"WeekPhase":"Story: Find time with familiar people or meet someone nearby / Crew sessions, offers, repeats, new plans, and partners run in order","FriendshipRun":"Story: Find time with familiar people or meet someone nearby / Crew sessions, offers, repeats, new plans, and partners run in order","RecurringKind":"Story: Find time with familiar people or meet someone nearby / Recurring plans reserve places for later passes","PartnerPair":"Story: Find time with familiar people or meet someone nearby / Activity partner reservations use a separate per-member allowance"}};

/** Story: Find time with familiar people or meet someone nearby / Crew sessions, offers, repeats, new plans, and partners run in order (spec/friendshipWeek.md) */
export const initial: FriendshipRun = { phase: "CrewSessions", spreadNew: false, recurring: mapNew_friendshipWeek<string, boolean>(), newUsed: mapNew_friendshipWeek<string, boolean>(), newInvited: mapNew_friendshipWeek<string, boolean>(), partnerCounts: mapNew_friendshipWeek<string, number>() };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: FriendshipRun): boolean {
  return true;
}

/** Story: Find time with familiar people or meet someone nearby / A split table still belongs to one invitation in the simulator report (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function friendCountsProposal(additionalTable: boolean): boolean {
  return !additionalTable;
}

/** Story: Find time with familiar people or meet someone nearby / A split table still belongs to one invitation in the simulator report (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function friendCountsProbedProposal(additionalTable: boolean, probes: number): boolean {
  return friendCountsProposal(additionalTable) && probes > 0;
}

/** Story: Find time with familiar people or meet someone nearby / A split table still belongs to one invitation in the simulator report (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function lawAdditionalTableCannotCountAsProbed(probes: number): boolean {
  //@ ensures \result === true
  return !friendCountsProbedProposal(true, probes);
}

/** Story: Find time with familiar people or meet someone nearby / Crew sessions, offers, repeats, new plans, and partners run in order (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function canBeginCrewOffers(s: FriendshipRun): boolean {
  return s.phase === "CrewSessions";
}

/** Story: Find time with familiar people or meet someone nearby / Crew sessions, offers, repeats, new plans, and partners run in order (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function beginCrewOffers(s: FriendshipRun): FriendshipRun {
  //@ ensures (inv(s) && canBeginCrewOffers(s)) ==> stepCompletedWeekStaysClosed(s, \result)
  return { ...s, phase: "CrewOffers" };
}

/** Story: Find time with familiar people or meet someone nearby / Crew sessions, offers, repeats, new plans, and partners run in order (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function canBeginRepeats(s: FriendshipRun): boolean {
  return s.phase === "CrewOffers";
}

/** Story: Find time with familiar people or meet someone nearby / Crew sessions, offers, repeats, new plans, and partners run in order (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function beginRepeats(s: FriendshipRun): FriendshipRun {
  //@ ensures (inv(s) && canBeginRepeats(s)) ==> stepCompletedWeekStaysClosed(s, \result)
  return { ...s, phase: "RepeatPlans" };
}

/** Story: Find time with familiar people or meet someone nearby / Crew sessions, offers, repeats, new plans, and partners run in order (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function canBeginNewPlans(s: FriendshipRun): boolean {
  return s.phase === "RepeatPlans";
}

/** Story: Find time with familiar people or meet someone nearby / Crew sessions, offers, repeats, new plans, and partners run in order (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function beginNewPlans(s: FriendshipRun, spreadNew: boolean): FriendshipRun {
  //@ ensures (inv(s) && canBeginNewPlans(s)) ==> stepCompletedWeekStaysClosed(s, \result)
  return { ...s, phase: "NewPlans", spreadNew: spreadNew };
}

/** Story: Find time with familiar people or meet someone nearby / Crew sessions, offers, repeats, new plans, and partners run in order (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function canBeginPartners(s: FriendshipRun): boolean {
  return s.phase === "NewPlans";
}

/** Story: Find time with familiar people or meet someone nearby / Crew sessions, offers, repeats, new plans, and partners run in order (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function beginPartners(s: FriendshipRun): FriendshipRun {
  //@ ensures (inv(s) && canBeginPartners(s)) ==> stepCompletedWeekStaysClosed(s, \result)
  return { ...s, phase: "PartnerIntros" };
}

/** Story: Find time with familiar people or meet someone nearby / Crew sessions, offers, repeats, new plans, and partners run in order (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function canFinishWeek(s: FriendshipRun): boolean {
  return s.phase === "PartnerIntros";
}

/** Story: Find time with familiar people or meet someone nearby / Crew sessions, offers, repeats, new plans, and partners run in order (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function finishWeek(s: FriendshipRun): FriendshipRun {
  //@ ensures (inv(s) && canFinishWeek(s)) ==> stepCompletedWeekStaysClosed(s, \result)
  return { ...s, phase: "WeekComplete" };
}

/** Story: Find time with familiar people or meet someone nearby / Crew sessions, offers, repeats, new plans, and partners run in order (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function stepCompletedWeekStaysClosed(before: FriendshipRun, after: FriendshipRun): boolean {
  return !(before.phase === "WeekComplete") || after.phase === "WeekComplete";
}

/** Story: Find time with familiar people or meet someone nearby / Recurring plans reserve places for later passes (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function reserveIds(used: Record<string, boolean>, members: string[]): Record<string, boolean> {
  return members.reduce((seen: Record<string, boolean>, memberId: string) => mapPut_friendshipWeek(seen, memberId, true), used);
}

/** Story: Find time with familiar people or meet someone nearby / Recurring plans reserve places for later passes (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function recurringAvailable(s: FriendshipRun, memberId: string): boolean {
  return !mapHas_friendshipWeek(s.recurring, memberId);
}

/** Story: Find time with familiar people or meet someone nearby / Recurring plans reserve places for later passes (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function canReserveRecurring(s: FriendshipRun, kind: RecurringKind, members: string[]): boolean {
  return (s.phase === "CrewSessions" && kind === "Session") || (((s.phase === "CrewOffers" && kind === "Offer") || (s.phase === "RepeatPlans" && kind === "Repeat")) && !members.some((memberId: string) => !recurringAvailable(s, memberId)));
}

/** Story: Find time with familiar people or meet someone nearby / Recurring plans reserve places for later passes (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function reserveRecurring(s: FriendshipRun, kind: RecurringKind, members: string[]): FriendshipRun {
  //@ ensures (inv(s) && canReserveRecurring(s, kind, members)) ==> stepCompletedWeekStaysClosed(s, \result)
  return { ...s, recurring: reserveIds(s.recurring, members) };
}

/** Story: Find time with familiar people or meet someone nearby / A Friendship repeat uses its own completed table and a fresh review (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function friendshipRepeatSourceAllowed(completed: boolean, settlementComplete: boolean, crewActive: boolean, alreadyOffered: boolean): boolean {
  return completed && settlementComplete && !(crewActive || alreadyOffered);
}

/** Story: Find time with familiar people or meet someone nearby / A Friendship repeat uses its own completed table and a fresh review (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function friendshipRepeatBookingProofCurrent(replyRevision: number, currentRevision: number, settledBooking: boolean): boolean {
  return replyRevision >= 0 && replyRevision === currentRevision && settledBooking;
}

/** Story: Find time with familiar people or meet someone nearby / A Friendship repeat uses its own completed table and a fresh review (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function lawFriendshipRepeatNeedsSettledBooking(replyRevision: number, currentRevision: number): boolean {
  //@ ensures \result === true
  return !friendshipRepeatBookingProofCurrent(replyRevision, currentRevision, false);
}

/** Story: Find time with familiar people or meet someone nearby / A Friendship repeat uses its own completed table and a fresh review (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function friendshipRepeatAttendanceAllowed(booked: boolean, came: boolean, again: boolean, noShowReported: boolean, crewDeclined: boolean): boolean {
  return booked && came && again && !(noShowReported || crewDeclined);
}

/** Story: Find time with familiar people or meet someone nearby / A Friendship repeat uses its own completed table and a fresh review (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function friendshipRepeatRosterCurrent(expected: string[], offered: string[]): boolean {
  return expected.length >= 3 && expected.length <= 6 && equal_friendshipWeek(expected, offered);
}

/** Story: Find time with familiar people or meet someone nearby / A Friendship repeat uses its own completed table and a fresh review (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function lawFriendshipRepeatNeedsOriginalRoster(expected: string[], offered: string[]): boolean {
  //@ ensures \result === true
  return !friendshipRepeatRosterCurrent(expected, offered) || equal_friendshipWeek(expected, offered);
}

/** Story: Find time with familiar people or meet someone nearby / A Friendship repeat uses its own completed table and a fresh review (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function friendshipRepeatHostIndex(previousIndex: number, seats: number): number {
  return previousIndex < 0 || exact_friendshipWeek(previousIndex + 1) >= seats ? 0 : exact_friendshipWeek(previousIndex + 1);
}

/** Story: Find time with familiar people or meet someone nearby / New plans reserve each invitee once (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function newPlanUsed(s: FriendshipRun, memberId: string): boolean {
  return mapHas_friendshipWeek(s.newUsed, memberId);
}

/** Story: Find time with familiar people or meet someone nearby / New plans reserve each invitee once (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function newPlanAvailable(s: FriendshipRun, memberId: string): boolean {
  return !newPlanUsed(s, memberId) && (!s.spreadNew || recurringAvailable(s, memberId));
}

/** Story: Find time with familiar people or meet someone nearby / New plans reserve each invitee once (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function newPlanAlternateCanRemain(s: FriendshipRun, memberId: string): boolean {
  return !mapHas_friendshipWeek(s.newInvited, memberId);
}

/** Story: Find time with familiar people or meet someone nearby / New plans reserve each invitee once (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function canReserveNewPlan(s: FriendshipRun, invited: string[], alternates: string[], reserveAlternates: boolean): boolean {
  return s.phase === "NewPlans" && !invited.some((memberId: string) => !newPlanAvailable(s, memberId)) && (!reserveAlternates || !alternates.some((memberId: string) => !newPlanAvailable(s, memberId)));
}

/** Story: Find time with familiar people or meet someone nearby / New plans reserve each invitee once (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function reserveNewPlan(s: FriendshipRun, invited: string[], alternates: string[], reserveAlternates: boolean): FriendshipRun {
  //@ ensures (inv(s) && canReserveNewPlan(s, invited, alternates, reserveAlternates)) ==> stepCompletedWeekStaysClosed(s, \result)
  const local_0 = reserveIds(s.newUsed, invited);
  return { ...s, newInvited: reserveIds(s.newInvited, invited), newUsed: reserveAlternates ? reserveIds(local_0, alternates) : local_0 };
}

/** Story: Find time with familiar people or meet someone nearby / New plans reserve each invitee once (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function sometimesPublishesAPlan(s: FriendshipRun): boolean {
  return s.phase === "WeekComplete" && !newPlanAlternateCanRemain(s, "one");
}

/** Story: Find time with familiar people or meet someone nearby / A standby has no initial invitation and holds one bench place (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function friendStandbyCanRemain(hasInitialInvitation: boolean, hasStandbyPlace: boolean): boolean {
  return !(hasInitialInvitation || hasStandbyPlace);
}

/** Story: Find time with familiar people or meet someone nearby / A standby has no initial invitation and holds one bench place (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function lawFriendStandbyHasNoOtherSeat(hasInitialInvitation: boolean, hasStandbyPlace: boolean): boolean {
  //@ ensures \result === true
  return !friendStandbyCanRemain(hasInitialInvitation, hasStandbyPlace) || (!hasInitialInvitation && !hasStandbyPlace);
}

/** Story: Find time with familiar people or meet someone nearby / A standby has no initial invitation and holds one bench place (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function lawFriendUnassignedStandbyCanRemain(hasInitialInvitation: boolean, hasStandbyPlace: boolean): boolean {
  //@ ensures \result === true
  return !(!hasInitialInvitation && !hasStandbyPlace) || friendStandbyCanRemain(hasInitialInvitation, hasStandbyPlace);
}

/** Story: Find time with familiar people or meet someone nearby / An unsuccessful starting member leaves the rest of the table candidates available (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function friendTableHasMinimumCandidates(compatibleCandidates: number, minimumInvitees: number): boolean {
  return compatibleCandidates >= minimumInvitees;
}

/** Story: Find time with familiar people or meet someone nearby / An unsuccessful starting member leaves the rest of the table candidates available (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function lawFriendTableBelowMinimumIsRefused(compatibleCandidates: number, minimumInvitees: number): boolean {
  //@ ensures \result === true
  return !(compatibleCandidates < minimumInvitees) || !friendTableHasMinimumCandidates(compatibleCandidates, minimumInvitees);
}

/** Story: Find time with familiar people or meet someone nearby / An unsuccessful starting member leaves the rest of the table candidates available (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function friendTableTriesNextStarter(tableReserved: boolean, startersLeft: number): boolean {
  return !tableReserved && startersLeft > 0;
}

/** Story: Find time with familiar people or meet someone nearby / An unsuccessful starting member leaves the rest of the table candidates available (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function lawFriendTableStopsAfterAReservedTable(startersLeft: number): boolean {
  //@ ensures \result === true
  return !friendTableTriesNextStarter(true, startersLeft);
}

/** Story: Find time with familiar people or meet someone nearby / An unsuccessful starting member leaves the rest of the table candidates available (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function lawFriendTableStopsWhenNoStarterIsLeft(tableReserved: boolean): boolean {
  //@ ensures \result === true
  return !friendTableTriesNextStarter(tableReserved, 0);
}

/** Story: Find time with familiar people or meet someone nearby / Activity partner reservations use a separate per-member allowance (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function partnerCount(s: FriendshipRun, memberId: string): number {
  return lookup0_friendshipWeek(s.partnerCounts, memberId, 0);
}

/** Story: Find time with familiar people or meet someone nearby / Activity partner reservations use a separate per-member allowance (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function canReservePartner(s: FriendshipRun, pair: PartnerPair, limit: number): boolean {
  return s.phase === "PartnerIntros" && pair.first !== pair.second && partnerCount(s, pair.first) < limit && partnerCount(s, pair.second) < limit;
}

/** Story: Find time with familiar people or meet someone nearby / Activity partner reservations use a separate per-member allowance (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function reservePartner(s: FriendshipRun, pair: PartnerPair, limit: number): FriendshipRun {
  //@ ensures (inv(s) && canReservePartner(s, pair, limit)) ==> stepCompletedWeekStaysClosed(s, \result)
  return { ...s, partnerCounts: mapPut_friendshipWeek(mapPut_friendshipWeek(s.partnerCounts, pair.first, exact_friendshipWeek(partnerCount(s, pair.first) + 1)), pair.second, exact_friendshipWeek(partnerCount(s, pair.second) + 1)) };
}

/** Story: Find time with familiar people or meet someone nearby / Activity partner reservations use a separate per-member allowance (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function sometimesPublishesAPartner(s: FriendshipRun): boolean {
  return s.phase === "WeekComplete" && partnerCount(s, "one") > 0;
}

/** Story: Find time with familiar people or meet someone nearby / The simulator counts contact after a visible concern (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function friendAdversaryKnownAtProposal(visibleConcern: boolean, holdAlreadyInEffect: boolean): boolean {
  return visibleConcern || holdAlreadyInEffect;
}

/** Story: Find time with familiar people or meet someone nearby / The simulator counts contact after a visible concern (spec/friendshipWeek.md) @throws {never} */
//@ pure
export function lawFriendExistingHoldMakesAdversaryKnown(visibleConcern: boolean): boolean {
  //@ ensures \result === true
  return friendAdversaryKnownAtProposal(visibleConcern, true);
}

function adapter_field_friendshipWeek(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: FriendshipRun, event: Event): boolean {
  if (event.type === "beginCrewOffers") return canBeginCrewOffers(current);
  if (event.type === "beginRepeats") return canBeginRepeats(current);
  if (event.type === "beginNewPlans") return canBeginNewPlans(current);
  if (event.type === "beginPartners") return canBeginPartners(current);
  if (event.type === "finishWeek") return canFinishWeek(current);
  if (event.type === "reserveRecurring") return canReserveRecurring(current, event.kind, event.members);
  if (event.type === "reserveNewPlan") return canReserveNewPlan(current, event.invited, event.alternates, event.reserveAlternates);
  if (event.type === "reservePartner") return canReservePartner(current, event.pair, event.limit);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: FriendshipRun, event: Event): FriendshipRun {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "beginCrewOffers") return canBeginCrewOffers(current) ? beginCrewOffers(current) : current;
  if (event.type === "beginRepeats") return canBeginRepeats(current) ? beginRepeats(current) : current;
  if (event.type === "beginNewPlans") return canBeginNewPlans(current) ? beginNewPlans(current, event.spreadNew) : current;
  if (event.type === "beginPartners") return canBeginPartners(current) ? beginPartners(current) : current;
  if (event.type === "finishWeek") return canFinishWeek(current) ? finishWeek(current) : current;
  if (event.type === "reserveRecurring") return canReserveRecurring(current, event.kind, event.members) ? reserveRecurring(current, event.kind, event.members) : current;
  if (event.type === "reserveNewPlan") return canReserveNewPlan(current, event.invited, event.alternates, event.reserveAlternates) ? reserveNewPlan(current, event.invited, event.alternates, event.reserveAlternates) : current;
  if (event.type === "reservePartner") return canReservePartner(current, event.pair, event.limit) ? reservePartner(current, event.pair, event.limit) : current;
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
    const parse_PartnerPair = (v: unknown): PartnerPair | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const f0_r0 = Object.hasOwn(o0, "first") ? o0["first"] : undefined; const f0_v0 = typeof f0_r0 === "string" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "second") ? o0["second"] : undefined; const f0_v1 = typeof f0_r1 === "string" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; return { first: f0_v0, second: f0_v1 }; };
    if (type === "beginCrewOffers") return { type: "beginCrewOffers" };
    if (type === "beginRepeats") return { type: "beginRepeats" };
    if (type === "beginNewPlans") { const r0 = Object.hasOwn(raw, "spreadNew") ? raw["spreadNew"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "beginNewPlans", spreadNew: p0 }; }
    if (type === "beginPartners") return { type: "beginPartners" };
    if (type === "finishWeek") return { type: "finishWeek" };
    if (type === "reserveRecurring") { const r0 = Object.hasOwn(raw, "kind") ? raw["kind"] : undefined; const p0 = (r0 === "Session" || r0 === "Offer" || r0 === "Repeat") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "members") ? raw["members"] : undefined; const p1 = ((v0: unknown): string[] | undefined => { if (!Array.isArray(v0)) return undefined; const out0: string[] = new Array(v0.length); for (let i0 = 0; i0 < v0.length; i0++) { if (!Object.hasOwn(v0, i0)) return undefined; const r0 = v0[i0]; const item0 = typeof r0 === "string" ? r0 : undefined; if (item0 === undefined) return undefined; out0[i0] = item0; } return out0; })(r1); if (p1 === undefined) return undefined; return { type: "reserveRecurring", kind: p0, members: p1 }; }
    if (type === "reserveNewPlan") { const r0 = Object.hasOwn(raw, "invited") ? raw["invited"] : undefined; const p0 = ((v0: unknown): string[] | undefined => { if (!Array.isArray(v0)) return undefined; const out0: string[] = new Array(v0.length); for (let i0 = 0; i0 < v0.length; i0++) { if (!Object.hasOwn(v0, i0)) return undefined; const r0 = v0[i0]; const item0 = typeof r0 === "string" ? r0 : undefined; if (item0 === undefined) return undefined; out0[i0] = item0; } return out0; })(r0); if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "alternates") ? raw["alternates"] : undefined; const p1 = ((v0: unknown): string[] | undefined => { if (!Array.isArray(v0)) return undefined; const out0: string[] = new Array(v0.length); for (let i0 = 0; i0 < v0.length; i0++) { if (!Object.hasOwn(v0, i0)) return undefined; const r0 = v0[i0]; const item0 = typeof r0 === "string" ? r0 : undefined; if (item0 === undefined) return undefined; out0[i0] = item0; } return out0; })(r1); if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "reserveAlternates") ? raw["reserveAlternates"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "reserveNewPlan", invited: p0, alternates: p1, reserveAlternates: p2 }; }
    if (type === "reservePartner") { const r0 = Object.hasOwn(raw, "pair") ? raw["pair"] : undefined; const p0 = parse_PartnerPair(r0); if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "limit") ? raw["limit"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; return { type: "reservePartner", pair: p0, limit: p1 }; }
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
export function parseState(x: unknown): FriendshipRun | undefined {
  return adapter_state_friendshipWeek(x, false);
}

/** Decode state persisted by Vibestack 0.3.4 and earlier, where every string map key has one extra "$". @throws {never} */
//@ skip
export function parseLegacyState(x: unknown): FriendshipRun | undefined {
  return adapter_state_friendshipWeek(x, true);
}

//@ skip
function adapter_state_friendshipWeek(x: unknown, legacyMapKeys: boolean): FriendshipRun | undefined {
  try {
    const parse_FriendshipRun = (v: unknown): FriendshipRun | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 6) return undefined; const f0_r0 = adapter_field_friendshipWeek(o0, "phase"); const f0_v0 = (f0_r0 === "CrewSessions" || f0_r0 === "CrewOffers" || f0_r0 === "RepeatPlans" || f0_r0 === "NewPlans" || f0_r0 === "PartnerIntros" || f0_r0 === "WeekComplete") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_friendshipWeek(o0, "spreadNew"); const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_friendshipWeek(o0, "recurring"); const f0_v2 = ((v1: unknown): Record<string, boolean> | undefined => { if (typeof v1 !== "object" || v1 === null || Array.isArray(v1)) return undefined; const o1 = v1 as Record<string, unknown>; const out1: Record<string, boolean> = Object.create(null); if (Object.getPrototypeOf(o1) !== null && Object.getPrototypeOf(o1) !== Object.prototype) return undefined; for (const k1 of Reflect.ownKeys(o1)) { if (typeof k1 !== "string") return undefined; if (!(!legacyMapKeys || k1.startsWith("$"))) return undefined; const r1 = adapter_field_friendshipWeek(o1, k1); const item1 = typeof r1 === "boolean" ? r1 : undefined; if (item1 === undefined) return undefined; out1[legacyMapKeys ? k1.slice(1) : k1] = item1; } return out1 as Record<string, boolean>; })(f0_r2); if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_friendshipWeek(o0, "newUsed"); const f0_v3 = ((v1: unknown): Record<string, boolean> | undefined => { if (typeof v1 !== "object" || v1 === null || Array.isArray(v1)) return undefined; const o1 = v1 as Record<string, unknown>; const out1: Record<string, boolean> = Object.create(null); if (Object.getPrototypeOf(o1) !== null && Object.getPrototypeOf(o1) !== Object.prototype) return undefined; for (const k1 of Reflect.ownKeys(o1)) { if (typeof k1 !== "string") return undefined; if (!(!legacyMapKeys || k1.startsWith("$"))) return undefined; const r1 = adapter_field_friendshipWeek(o1, k1); const item1 = typeof r1 === "boolean" ? r1 : undefined; if (item1 === undefined) return undefined; out1[legacyMapKeys ? k1.slice(1) : k1] = item1; } return out1 as Record<string, boolean>; })(f0_r3); if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_friendshipWeek(o0, "newInvited"); const f0_v4 = ((v1: unknown): Record<string, boolean> | undefined => { if (typeof v1 !== "object" || v1 === null || Array.isArray(v1)) return undefined; const o1 = v1 as Record<string, unknown>; const out1: Record<string, boolean> = Object.create(null); if (Object.getPrototypeOf(o1) !== null && Object.getPrototypeOf(o1) !== Object.prototype) return undefined; for (const k1 of Reflect.ownKeys(o1)) { if (typeof k1 !== "string") return undefined; if (!(!legacyMapKeys || k1.startsWith("$"))) return undefined; const r1 = adapter_field_friendshipWeek(o1, k1); const item1 = typeof r1 === "boolean" ? r1 : undefined; if (item1 === undefined) return undefined; out1[legacyMapKeys ? k1.slice(1) : k1] = item1; } return out1 as Record<string, boolean>; })(f0_r4); if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_friendshipWeek(o0, "partnerCounts"); const f0_v5 = ((v1: unknown): Record<string, number> | undefined => { if (typeof v1 !== "object" || v1 === null || Array.isArray(v1)) return undefined; const o1 = v1 as Record<string, unknown>; const out1: Record<string, number> = Object.create(null); if (Object.getPrototypeOf(o1) !== null && Object.getPrototypeOf(o1) !== Object.prototype) return undefined; for (const k1 of Reflect.ownKeys(o1)) { if (typeof k1 !== "string") return undefined; if (!(!legacyMapKeys || k1.startsWith("$"))) return undefined; const r1 = adapter_field_friendshipWeek(o1, k1); const item1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (item1 === undefined) return undefined; out1[legacyMapKeys ? k1.slice(1) : k1] = item1; } return out1 as Record<string, number>; })(f0_r5); if (f0_v5 === undefined) return undefined; return { phase: f0_v0, spreadNew: f0_v1, recurring: f0_v2, newUsed: f0_v3, newInvited: f0_v4, partnerCounts: f0_v5 }; };
    const parsed: FriendshipRun | undefined = parse_FriendshipRun(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): FriendshipRun {
  //@ ensures inv(\result)
  return initial;
}

/** Decode versioned local storage or a state written by Vibestack 0.3.4 and earlier. @throws {never} */
//@ skip
export function parseStoredState(x: unknown): FriendshipRun | undefined {
  try {
    return Array.isArray(x) && x.length === 2 && x[0] === "vibestack.state/1"
      ? parseState(x[1]) : parseLegacyState(x);
  } catch {
    return undefined;
  }
}

/** Record the format of string map keys in generated Machine storage. @throws {never} */
//@ skip
export function encodeStoredState(current: FriendshipRun): string {
  return JSON.stringify(["vibestack.state/1", current]);
}

/** What a map holds for a key, or `otherwise` if it holds nothing for it. @throws {never} */
//@ pure
export function lookup0_friendshipWeek(m: Record<string, number>, k: string, otherwise: number): number {
  const key = k;
  return Object.hasOwn(m, key) ? (m[key] as number) : otherwise;
}

/** A prototype-free map holding the given entries, safe for any string key including `__proto__` and `constructor`. @throws {never} */
export function mapNew_friendshipWeek<K extends string | number, V>(entries?: readonly (readonly [K, V])[]): Record<K, V> {
  const m = Object.create(null) as Record<K, V>;
  if (entries) for (const [k, v] of entries) m[k] = v;
  return m;
}

/** Copy a map with one key set, keeping a null prototype so no key can touch `Object.prototype`. @throws {never} */
export function mapPut_friendshipWeek<K extends string | number, V>(m: Record<K, V>, k: NoInfer<K>, v: NoInfer<V>): Record<K, V> {
  const next = Object.assign(Object.create(null), m) as Record<K, V>;
  next[k] = v;
  return next;
}

/** Whether a map holds `k` as an own key. @throws {never} */
export function mapHas_friendshipWeek<K extends string | number, V>(m: Record<K, V>, k: NoInfer<K>): boolean {
  return Object.hasOwn(m, k);
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_friendshipWeek(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}

/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set). @throws {never} */
export function equal_friendshipWeek(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equal_friendshipWeek(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => Object.hasOwn(b, k) && equal_friendshipWeek((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
