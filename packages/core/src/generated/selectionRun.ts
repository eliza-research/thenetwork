// GENERATED from spec/selectionRun.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Select compatible proposals within the run’s limits / Exposure selection precedes exploration and greedy selection (spec/selectionRun.md) */
export type SelectionPhase = "Exposure" | "Exploration" | "Greedy" | "Complete";
/** Story: Select compatible proposals within the run’s limits / Exposure selection precedes exploration and greedy selection (spec/selectionRun.md) */
export interface SelectionMember { id: string; unavailable: boolean; priorProactive: number; proactiveLimit: number; contributor: boolean; priorContribution: number; contributionLimit: number }
/** Story: Select compatible proposals within the run’s limits / Exposure selection precedes exploration and greedy selection (spec/selectionRun.md) */
export interface SelectionRefusal { member: SelectionMember; proactiveAtRefusal: number; contributionAtRefusal: number }
/** Story: Select compatible proposals within the run’s limits / Exposure selection precedes exploration and greedy selection (spec/selectionRun.md) */
export interface SelectionRun { phase: SelectionPhase; selectedCount: number; selectedKeys: Record<string, boolean>; usedPairs: Record<string, boolean>; byCity: Record<string, number>; proactive: Record<string, number>; contribution: Record<string, number>; greedyBound: number; refusals: SelectionRefusal[] }
/** Story: Select compatible proposals within the run’s limits / Each reservation checks the city, pair, and member limits (spec/selectionRun.md) */
export interface SelectionChoice { candidateKey: string; city: string; cityLimit: number; members: SelectionMember[]; pairKeys: string[] }

/** One variant per transition in the spec. */
export type Event =
  | { type: "beginExploration" }
  | { type: "beginGreedy" }
  | { type: "completeRun" }
  | { type: "reserveSelection"; choice: SelectionChoice; timeFree: boolean; exploring: boolean; packAllows: boolean; value: number }
  | { type: "refuseSelection"; choice: SelectionChoice; value: number; blockedMember: SelectionMember };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/selectionRun.md","transitions":{"beginExploration":"Story: Select compatible proposals within the run’s limits / Exposure selection precedes exploration and greedy selection","beginGreedy":"Story: Select compatible proposals within the run’s limits / Exposure selection precedes exploration and greedy selection","completeRun":"Story: Select compatible proposals within the run’s limits / Exposure selection precedes exploration and greedy selection","reserveSelection":"Story: Select compatible proposals within the run’s limits / Reserving a proposal consumes its slots together","refuseSelection":"Story: Select compatible proposals within the run’s limits / A greedy refusal names a member who stays without room"},"guards":{"beginExploration":"Story: Select compatible proposals within the run’s limits / Exposure selection precedes exploration and greedy selection","beginGreedy":"Story: Select compatible proposals within the run’s limits / Exposure selection precedes exploration and greedy selection","completeRun":"Story: Select compatible proposals within the run’s limits / Exposure selection precedes exploration and greedy selection","reserveSelection":"Story: Select compatible proposals within the run’s limits / Each reservation checks the city, pair, and member limits","refuseSelection":"Story: Select compatible proposals within the run’s limits / A greedy refusal names a member who stays without room"},"schemas":{"SelectionPhase":"Story: Select compatible proposals within the run’s limits / Exposure selection precedes exploration and greedy selection","SelectionMember":"Story: Select compatible proposals within the run’s limits / Exposure selection precedes exploration and greedy selection","SelectionRefusal":"Story: Select compatible proposals within the run’s limits / Exposure selection precedes exploration and greedy selection","SelectionRun":"Story: Select compatible proposals within the run’s limits / Exposure selection precedes exploration and greedy selection","SelectionChoice":"Story: Select compatible proposals within the run’s limits / Each reservation checks the city, pair, and member limits"}};

/** Story: Select compatible proposals within the run’s limits / Exposure selection precedes exploration and greedy selection (spec/selectionRun.md) */
export const selectionGreedyBoundStart: number = 1000000000;
/** Story: Select compatible proposals within the run’s limits / Exposure selection precedes exploration and greedy selection (spec/selectionRun.md) */
export const initial: SelectionRun = { phase: "Exposure", selectedCount: 0, selectedKeys: mapNew_selectionRun<string, boolean>(), usedPairs: mapNew_selectionRun<string, boolean>(), byCity: mapNew_selectionRun<string, number>(), proactive: mapNew_selectionRun<string, number>(), contribution: mapNew_selectionRun<string, number>(), greedyBound: selectionGreedyBoundStart, refusals: ([] as SelectionRefusal[]) };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: SelectionRun): boolean {
  return alwaysSelectedCountIsNonnegative(current) && alwaysRefusedMemberStaysFull(current);
}

/** Story: Select compatible proposals within the run’s limits / Exposure selection precedes exploration and greedy selection (spec/selectionRun.md) @throws {never} */
//@ pure
export function canBeginExploration(s: SelectionRun): boolean {
  return s.phase === "Exposure";
}

/** Story: Select compatible proposals within the run’s limits / Exposure selection precedes exploration and greedy selection (spec/selectionRun.md) @throws {never} */
//@ pure
export function beginExploration(s: SelectionRun): SelectionRun {
  //@ ensures (inv(s) && canBeginExploration(s)) ==> alwaysSelectedCountIsNonnegative(\result)
  //@ ensures (inv(s) && canBeginExploration(s)) ==> alwaysRefusedMemberStaysFull(\result)
  //@ ensures (inv(s) && canBeginExploration(s)) ==> stepCompletedRunStaysClosed(s, \result)
  //@ ensures (inv(s) && canBeginExploration(s)) ==> stepGreedyValuesNeverRise(s, \result)
  //@ ensures (inv(s) && canBeginExploration(s)) ==> stepOnlyReserveIncreasesSelections(s, "beginExploration", \result)
  //@ ensures (inv(s) && canBeginExploration(s)) ==> stepRefusedMemberGetsNoReservation(s, \result)
  return { ...s, phase: "Exploration" };
}

/** Story: Select compatible proposals within the run’s limits / Exposure selection precedes exploration and greedy selection (spec/selectionRun.md) @throws {never} */
//@ pure
export function canBeginGreedy(s: SelectionRun): boolean {
  return s.phase === "Exploration";
}

/** Story: Select compatible proposals within the run’s limits / Exposure selection precedes exploration and greedy selection (spec/selectionRun.md) @throws {never} */
//@ pure
export function beginGreedy(s: SelectionRun): SelectionRun {
  //@ ensures (inv(s) && canBeginGreedy(s)) ==> alwaysSelectedCountIsNonnegative(\result)
  //@ ensures (inv(s) && canBeginGreedy(s)) ==> alwaysRefusedMemberStaysFull(\result)
  //@ ensures (inv(s) && canBeginGreedy(s)) ==> stepCompletedRunStaysClosed(s, \result)
  //@ ensures (inv(s) && canBeginGreedy(s)) ==> stepGreedyValuesNeverRise(s, \result)
  //@ ensures (inv(s) && canBeginGreedy(s)) ==> stepOnlyReserveIncreasesSelections(s, "beginGreedy", \result)
  //@ ensures (inv(s) && canBeginGreedy(s)) ==> stepRefusedMemberGetsNoReservation(s, \result)
  return { ...s, phase: "Greedy" };
}

/** Story: Select compatible proposals within the run’s limits / Exposure selection precedes exploration and greedy selection (spec/selectionRun.md) @throws {never} */
//@ pure
export function canCompleteRun(s: SelectionRun): boolean {
  return s.phase === "Greedy";
}

/** Story: Select compatible proposals within the run’s limits / Exposure selection precedes exploration and greedy selection (spec/selectionRun.md) @throws {never} */
//@ pure
export function completeRun(s: SelectionRun): SelectionRun {
  //@ ensures (inv(s) && canCompleteRun(s)) ==> alwaysSelectedCountIsNonnegative(\result)
  //@ ensures (inv(s) && canCompleteRun(s)) ==> alwaysRefusedMemberStaysFull(\result)
  //@ ensures (inv(s) && canCompleteRun(s)) ==> stepCompletedRunStaysClosed(s, \result)
  //@ ensures (inv(s) && canCompleteRun(s)) ==> stepGreedyValuesNeverRise(s, \result)
  //@ ensures (inv(s) && canCompleteRun(s)) ==> stepOnlyReserveIncreasesSelections(s, "completeRun", \result)
  //@ ensures (inv(s) && canCompleteRun(s)) ==> stepRefusedMemberGetsNoReservation(s, \result)
  return { ...s, phase: "Complete" };
}

/** Story: Select compatible proposals within the run’s limits / Exposure selection precedes exploration and greedy selection (spec/selectionRun.md) @throws {never} */
//@ pure
export function stepCompletedRunStaysClosed(before: SelectionRun, after: SelectionRun): boolean {
  return !(before.phase === "Complete") || after.phase === "Complete";
}

/** Story: Select compatible proposals within the run’s limits / Greedy decisions never rise in value (spec/selectionRun.md) @throws {never} */
//@ pure
export function selectionValueInOrder(s: SelectionRun, value: number): boolean {
  return s.phase !== "Greedy" || value <= s.greedyBound;
}

/** Story: Select compatible proposals within the run’s limits / Greedy decisions never rise in value (spec/selectionRun.md) @throws {never} */
//@ pure
export function stepGreedyValuesNeverRise(before: SelectionRun, after: SelectionRun): boolean {
  return after.greedyBound <= before.greedyBound;
}

/** Story: Select compatible proposals within the run’s limits / Greedy decisions never rise in value (spec/selectionRun.md) @throws {never} */
//@ pure
export function sometimesGreedyBoundLowered(s: SelectionRun): boolean {
  return s.greedyBound < selectionGreedyBoundStart;
}

/** Story: Select compatible proposals within the run’s limits / Each reservation checks the city, pair, and member limits (spec/selectionRun.md) @throws {never} */
//@ pure
export function numberUsed(counts: Record<string, number>, key: string): number {
  return lookup0_selectionRun(counts, key, 0);
}

/** Story: Select compatible proposals within the run’s limits / Each reservation checks the city, pair, and member limits (spec/selectionRun.md) @throws {never} */
//@ pure
export function selectedBefore(s: SelectionRun, candidateKey: string): boolean {
  return lookup1_selectionRun(s.selectedKeys, candidateKey, false);
}

/** Story: Select compatible proposals within the run’s limits / Each reservation checks the city, pair, and member limits (spec/selectionRun.md) @throws {never} */
//@ pure
export function pairAlreadyUsed(s: SelectionRun, pair: string): boolean {
  return lookup1_selectionRun(s.usedPairs, pair, false);
}

/** Story: Select compatible proposals within the run’s limits / Each reservation checks the city, pair, and member limits (spec/selectionRun.md) @throws {never} */
//@ pure
export function proactiveUsed(s: SelectionRun, id: string): number {
  return numberUsed(s.proactive, id);
}

/** Story: Select compatible proposals within the run’s limits / Each reservation checks the city, pair, and member limits (spec/selectionRun.md) @throws {never} */
//@ pure
export function memberHasRoom(s: SelectionRun, m: SelectionMember): boolean {
  return !m.unavailable && !(exact_selectionRun(exact_selectionRun(m.priorProactive + proactiveUsed(s, m.id)) + 1) > m.proactiveLimit) && (!m.contributor || !(exact_selectionRun(exact_selectionRun(m.priorContribution + numberUsed(s.contribution, m.id)) + 1) > m.contributionLimit));
}

/** Story: Select compatible proposals within the run’s limits / Each reservation checks the city, pair, and member limits (spec/selectionRun.md) @throws {never} */
//@ pure
export function selectionMemberRefused(s: SelectionRun, id: string): boolean {
  return s.refusals.some((r: SelectionRefusal) => r.member.id === id);
}

/** Story: Select compatible proposals within the run’s limits / Each reservation checks the city, pair, and member limits (spec/selectionRun.md) @throws {never} */
//@ pure
export function choiceHasRoom(s: SelectionRun, choice: SelectionChoice): boolean {
  return s.phase !== "Complete" && !selectedBefore(s, choice.candidateKey) && !(numberUsed(s.byCity, choice.city) >= choice.cityLimit) && !choice.members.some((m: SelectionMember) => !(memberHasRoom(s, m) && !selectionMemberRefused(s, m.id))) && !choice.pairKeys.some((pair: string) => !(!pairAlreadyUsed(s, pair)));
}

/** Story: Select compatible proposals within the run’s limits / Each reservation checks the city, pair, and member limits (spec/selectionRun.md) @throws {never} */
//@ pure
export function canReserveSelection(s: SelectionRun, choice: SelectionChoice, timeFree: boolean, exploring: boolean, packAllows: boolean, value: number): boolean {
  return packAllows && timeFree && exploring === (s.phase === "Exploration") && selectionValueInOrder(s, value) && choiceHasRoom(s, choice);
}

/** Story: Select compatible proposals within the run’s limits / Reserving a proposal consumes its slots together (spec/selectionRun.md) @throws {never} */
//@ pure
export function addUse(counts: Record<string, number>, key: string): Record<string, number> {
  return mapPut_selectionRun(counts, key, exact_selectionRun(numberUsed(counts, key) + 1));
}

/** Story: Select compatible proposals within the run’s limits / Reserving a proposal consumes its slots together (spec/selectionRun.md) @throws {never} */
//@ pure
export function reserveSelection(s: SelectionRun, choice: SelectionChoice, timeFree: boolean, exploring: boolean, packAllows: boolean, value: number): SelectionRun {
  //@ ensures (inv(s) && canReserveSelection(s, choice, timeFree, exploring, packAllows, value)) ==> alwaysSelectedCountIsNonnegative(\result)
  //@ ensures (inv(s) && canReserveSelection(s, choice, timeFree, exploring, packAllows, value)) ==> alwaysRefusedMemberStaysFull(\result)
  //@ ensures (inv(s) && canReserveSelection(s, choice, timeFree, exploring, packAllows, value)) ==> stepCompletedRunStaysClosed(s, \result)
  //@ ensures (inv(s) && canReserveSelection(s, choice, timeFree, exploring, packAllows, value)) ==> stepGreedyValuesNeverRise(s, \result)
  //@ ensures (inv(s) && canReserveSelection(s, choice, timeFree, exploring, packAllows, value)) ==> stepOnlyReserveIncreasesSelections(s, "reserveSelection", \result)
  //@ ensures (inv(s) && canReserveSelection(s, choice, timeFree, exploring, packAllows, value)) ==> stepRefusedMemberGetsNoReservation(s, \result)
  const local_0 = choice.pairKeys.reduce((pairs: Record<string, boolean>, pair: string) => mapPut_selectionRun(pairs, pair, true), s.usedPairs);
  const local_1 = choice.members.reduce((counts: Record<string, number>, m: SelectionMember) => addUse(counts, m.id), s.proactive);
  const local_2 = choice.members.reduce((counts: Record<string, number>, m: SelectionMember) => m.contributor ? addUse(counts, m.id) : counts, s.contribution);
  const local_3 = s.phase === "Greedy" ? value : s.greedyBound;
  return { ...s, selectedCount: exact_selectionRun(s.selectedCount + 1), selectedKeys: mapPut_selectionRun(s.selectedKeys, choice.candidateKey, true), usedPairs: local_0, byCity: addUse(s.byCity, choice.city), proactive: local_1, contribution: local_2, greedyBound: local_3 };
}

/** Story: Select compatible proposals within the run’s limits / Reserving a proposal consumes its slots together (spec/selectionRun.md) @throws {never} */
//@ pure
export function alwaysSelectedCountIsNonnegative(s: SelectionRun): boolean {
  return s.selectedCount >= 0;
}

/** Story: Select compatible proposals within the run’s limits / Reserving a proposal consumes its slots together (spec/selectionRun.md) @throws {never} */
//@ pure
export function stepOnlyReserveIncreasesSelections(before: SelectionRun, via: string, after: SelectionRun): boolean {
  return via === "reserveSelection" ? after.selectedCount === exact_selectionRun(before.selectedCount + 1) : after.selectedCount === before.selectedCount;
}

/** Story: Select compatible proposals within the run’s limits / Reserving a proposal consumes its slots together (spec/selectionRun.md) @throws {never} */
//@ pure
export function sometimesSelected(s: SelectionRun): boolean {
  return s.selectedCount > 0;
}

/** Story: Select compatible proposals within the run’s limits / Reserving a proposal consumes its slots together (spec/selectionRun.md) @throws {never} */
//@ pure
export function sometimesFinishedWithSelection(s: SelectionRun): boolean {
  return s.phase === "Complete" && s.selectedCount > 0;
}

/** Story: Select compatible proposals within the run’s limits / A greedy refusal names a member who stays without room (spec/selectionRun.md) @throws {never} */
//@ pure
export function selectionMemberFullAt(m: SelectionMember, proactive: number, contribution: number): boolean {
  return m.unavailable || exact_selectionRun(exact_selectionRun(m.priorProactive + proactive) + 1) > m.proactiveLimit || (m.contributor && exact_selectionRun(exact_selectionRun(m.priorContribution + contribution) + 1) > m.contributionLimit);
}

/** Story: Select compatible proposals within the run’s limits / A greedy refusal names a member who stays without room (spec/selectionRun.md) @throws {never} */
//@ pure
export function selectionChoiceHasMember(choice: SelectionChoice, m: SelectionMember): boolean {
  return choice.members.some((x: SelectionMember) => x.id === m.id && x.unavailable === m.unavailable && x.priorProactive === m.priorProactive && x.proactiveLimit === m.proactiveLimit && x.contributor === m.contributor && x.priorContribution === m.priorContribution && x.contributionLimit === m.contributionLimit);
}

/** Story: Select compatible proposals within the run’s limits / A greedy refusal names a member who stays without room (spec/selectionRun.md) @throws {never} */
//@ pure
export function canRefuseSelection(s: SelectionRun, choice: SelectionChoice, value: number, blockedMember: SelectionMember): boolean {
  return s.phase === "Greedy" && value <= s.greedyBound && !selectedBefore(s, choice.candidateKey) && selectionChoiceHasMember(choice, blockedMember) && !memberHasRoom(s, blockedMember);
}

/** Story: Select compatible proposals within the run’s limits / A greedy refusal names a member who stays without room (spec/selectionRun.md) @throws {never} */
//@ pure
export function refuseSelection(s: SelectionRun, choice: SelectionChoice, value: number, blockedMember: SelectionMember): SelectionRun {
  //@ ensures (inv(s) && canRefuseSelection(s, choice, value, blockedMember)) ==> alwaysSelectedCountIsNonnegative(\result)
  //@ ensures (inv(s) && canRefuseSelection(s, choice, value, blockedMember)) ==> alwaysRefusedMemberStaysFull(\result)
  //@ ensures (inv(s) && canRefuseSelection(s, choice, value, blockedMember)) ==> stepCompletedRunStaysClosed(s, \result)
  //@ ensures (inv(s) && canRefuseSelection(s, choice, value, blockedMember)) ==> stepGreedyValuesNeverRise(s, \result)
  //@ ensures (inv(s) && canRefuseSelection(s, choice, value, blockedMember)) ==> stepOnlyReserveIncreasesSelections(s, "refuseSelection", \result)
  //@ ensures (inv(s) && canRefuseSelection(s, choice, value, blockedMember)) ==> stepRefusedMemberGetsNoReservation(s, \result)
  const local_4: SelectionRefusal = { member: blockedMember, proactiveAtRefusal: proactiveUsed(s, blockedMember.id), contributionAtRefusal: numberUsed(s.contribution, blockedMember.id) };
  return { ...s, greedyBound: value, refusals: s.refusals.concat([local_4]) };
}

/** Story: Select compatible proposals within the run’s limits / A greedy refusal names a member who stays without room (spec/selectionRun.md) @throws {never} */
//@ pure
export function lawSelectionFullMemberStaysFull(blockedMember: SelectionMember, proactive: number, contribution: number, laterProactive: number, laterContribution: number): boolean {
  //@ ensures \result === true
  return !(selectionMemberFullAt(blockedMember, proactive, contribution) && proactive <= laterProactive && contribution <= laterContribution) || selectionMemberFullAt(blockedMember, laterProactive, laterContribution);
}

/** Story: Select compatible proposals within the run’s limits / A greedy refusal names a member who stays without room (spec/selectionRun.md) @throws {never} */
//@ pure
export function alwaysRefusedMemberStaysFull(s: SelectionRun): boolean {
  return !s.refusals.some((r: SelectionRefusal) => !(selectionMemberFullAt(r.member, r.proactiveAtRefusal, r.contributionAtRefusal) && r.proactiveAtRefusal <= proactiveUsed(s, r.member.id) && r.contributionAtRefusal <= numberUsed(s.contribution, r.member.id) && selectionMemberFullAt(r.member, proactiveUsed(s, r.member.id), numberUsed(s.contribution, r.member.id))));
}

/** Story: Select compatible proposals within the run’s limits / A greedy refusal names a member who stays without room (spec/selectionRun.md) @throws {never} */
//@ pure
export function stepRefusedMemberGetsNoReservation(before: SelectionRun, after: SelectionRun): boolean {
  return !before.refusals.some((r: SelectionRefusal) => !(proactiveUsed(after, r.member.id) === proactiveUsed(before, r.member.id) && numberUsed(after.contribution, r.member.id) === numberUsed(before.contribution, r.member.id)));
}

/** Story: Select compatible proposals within the run’s limits / A greedy refusal names a member who stays without room (spec/selectionRun.md) @throws {never} */
//@ pure
export function sometimesRefusedAfterReservation(s: SelectionRun): boolean {
  return s.refusals.some((r: SelectionRefusal) => r.proactiveAtRefusal > 0);
}

function adapter_field_selectionRun(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: SelectionRun, event: Event): boolean {
  if (event.type === "beginExploration") return canBeginExploration(current);
  if (event.type === "beginGreedy") return canBeginGreedy(current);
  if (event.type === "completeRun") return canCompleteRun(current);
  if (event.type === "reserveSelection") return canReserveSelection(current, event.choice, event.timeFree, event.exploring, event.packAllows, event.value);
  if (event.type === "refuseSelection") return canRefuseSelection(current, event.choice, event.value, event.blockedMember);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: SelectionRun, event: Event): SelectionRun {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "beginExploration") return canBeginExploration(current) ? beginExploration(current) : current;
  if (event.type === "beginGreedy") return canBeginGreedy(current) ? beginGreedy(current) : current;
  if (event.type === "completeRun") return canCompleteRun(current) ? completeRun(current) : current;
  if (event.type === "reserveSelection") return canReserveSelection(current, event.choice, event.timeFree, event.exploring, event.packAllows, event.value) ? reserveSelection(current, event.choice, event.timeFree, event.exploring, event.packAllows, event.value) : current;
  if (event.type === "refuseSelection") return canRefuseSelection(current, event.choice, event.value, event.blockedMember) ? refuseSelection(current, event.choice, event.value, event.blockedMember) : current;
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
    const parse_SelectionMember = (v: unknown): SelectionMember | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const f0_r0 = Object.hasOwn(o0, "id") ? o0["id"] : undefined; const f0_v0 = typeof f0_r0 === "string" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "unavailable") ? o0["unavailable"] : undefined; const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "priorProactive") ? o0["priorProactive"] : undefined; const f0_v2 = typeof f0_r2 === "number" && Number.isSafeInteger(f0_r2) ? f0_r2 + 0 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "proactiveLimit") ? o0["proactiveLimit"] : undefined; const f0_v3 = typeof f0_r3 === "number" && Number.isSafeInteger(f0_r3) ? f0_r3 + 0 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "contributor") ? o0["contributor"] : undefined; const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = Object.hasOwn(o0, "priorContribution") ? o0["priorContribution"] : undefined; const f0_v5 = typeof f0_r5 === "number" && Number.isSafeInteger(f0_r5) ? f0_r5 + 0 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = Object.hasOwn(o0, "contributionLimit") ? o0["contributionLimit"] : undefined; const f0_v6 = typeof f0_r6 === "number" && Number.isSafeInteger(f0_r6) ? f0_r6 + 0 : undefined; if (f0_v6 === undefined) return undefined; return { id: f0_v0, unavailable: f0_v1, priorProactive: f0_v2, proactiveLimit: f0_v3, contributor: f0_v4, priorContribution: f0_v5, contributionLimit: f0_v6 }; };
    const parse_SelectionChoice = (v: unknown): SelectionChoice | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const f0_r0 = Object.hasOwn(o0, "candidateKey") ? o0["candidateKey"] : undefined; const f0_v0 = typeof f0_r0 === "string" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "city") ? o0["city"] : undefined; const f0_v1 = typeof f0_r1 === "string" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "cityLimit") ? o0["cityLimit"] : undefined; const f0_v2 = typeof f0_r2 === "number" && Number.isSafeInteger(f0_r2) ? f0_r2 + 0 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "members") ? o0["members"] : undefined; const f0_v3 = ((v1: unknown): SelectionMember[] | undefined => { if (!Array.isArray(v1)) return undefined; const out1: SelectionMember[] = new Array(v1.length); for (let i1 = 0; i1 < v1.length; i1++) { if (!Object.hasOwn(v1, i1)) return undefined; const r1 = v1[i1]; const item1 = parse_SelectionMember(r1); if (item1 === undefined) return undefined; out1[i1] = item1; } return out1; })(f0_r3); if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "pairKeys") ? o0["pairKeys"] : undefined; const f0_v4 = ((v1: unknown): string[] | undefined => { if (!Array.isArray(v1)) return undefined; const out1: string[] = new Array(v1.length); for (let i1 = 0; i1 < v1.length; i1++) { if (!Object.hasOwn(v1, i1)) return undefined; const r1 = v1[i1]; const item1 = typeof r1 === "string" ? r1 : undefined; if (item1 === undefined) return undefined; out1[i1] = item1; } return out1; })(f0_r4); if (f0_v4 === undefined) return undefined; return { candidateKey: f0_v0, city: f0_v1, cityLimit: f0_v2, members: f0_v3, pairKeys: f0_v4 }; };
    if (type === "beginExploration") return { type: "beginExploration" };
    if (type === "beginGreedy") return { type: "beginGreedy" };
    if (type === "completeRun") return { type: "completeRun" };
    if (type === "reserveSelection") { const r0 = Object.hasOwn(raw, "choice") ? raw["choice"] : undefined; const p0 = parse_SelectionChoice(r0); if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "timeFree") ? raw["timeFree"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "exploring") ? raw["exploring"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "packAllows") ? raw["packAllows"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; const r4 = Object.hasOwn(raw, "value") ? raw["value"] : undefined; const p4 = typeof r4 === "number" && Number.isSafeInteger(r4) ? r4 + 0 : undefined; if (p4 === undefined) return undefined; return { type: "reserveSelection", choice: p0, timeFree: p1, exploring: p2, packAllows: p3, value: p4 }; }
    if (type === "refuseSelection") { const r0 = Object.hasOwn(raw, "choice") ? raw["choice"] : undefined; const p0 = parse_SelectionChoice(r0); if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "value") ? raw["value"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "blockedMember") ? raw["blockedMember"] : undefined; const p2 = parse_SelectionMember(r2); if (p2 === undefined) return undefined; return { type: "refuseSelection", choice: p0, value: p1, blockedMember: p2 }; }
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
export function parseState(x: unknown): SelectionRun | undefined {
  return adapter_state_selectionRun(x, false);
}

/** Decode state persisted by Vibestack 0.3.4 and earlier, where every string map key has one extra "$". @throws {never} */
//@ skip
export function parseLegacyState(x: unknown): SelectionRun | undefined {
  return adapter_state_selectionRun(x, true);
}

//@ skip
function adapter_state_selectionRun(x: unknown, legacyMapKeys: boolean): SelectionRun | undefined {
  try {
    const parse_SelectionMember = (v: unknown): SelectionMember | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 7) return undefined; const f0_r0 = adapter_field_selectionRun(o0, "id"); const f0_v0 = typeof f0_r0 === "string" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_selectionRun(o0, "unavailable"); const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_selectionRun(o0, "priorProactive"); const f0_v2 = typeof f0_r2 === "number" && Number.isSafeInteger(f0_r2) ? f0_r2 + 0 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_selectionRun(o0, "proactiveLimit"); const f0_v3 = typeof f0_r3 === "number" && Number.isSafeInteger(f0_r3) ? f0_r3 + 0 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_selectionRun(o0, "contributor"); const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_selectionRun(o0, "priorContribution"); const f0_v5 = typeof f0_r5 === "number" && Number.isSafeInteger(f0_r5) ? f0_r5 + 0 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = adapter_field_selectionRun(o0, "contributionLimit"); const f0_v6 = typeof f0_r6 === "number" && Number.isSafeInteger(f0_r6) ? f0_r6 + 0 : undefined; if (f0_v6 === undefined) return undefined; return { id: f0_v0, unavailable: f0_v1, priorProactive: f0_v2, proactiveLimit: f0_v3, contributor: f0_v4, priorContribution: f0_v5, contributionLimit: f0_v6 }; };
    const parse_SelectionRefusal = (v: unknown): SelectionRefusal | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 3) return undefined; const f0_r0 = adapter_field_selectionRun(o0, "member"); const f0_v0 = parse_SelectionMember(f0_r0); if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_selectionRun(o0, "proactiveAtRefusal"); const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_selectionRun(o0, "contributionAtRefusal"); const f0_v2 = typeof f0_r2 === "number" && Number.isSafeInteger(f0_r2) ? f0_r2 + 0 : undefined; if (f0_v2 === undefined) return undefined; return { member: f0_v0, proactiveAtRefusal: f0_v1, contributionAtRefusal: f0_v2 }; };
    const parse_SelectionRun = (v: unknown): SelectionRun | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 9) return undefined; const f0_r0 = adapter_field_selectionRun(o0, "phase"); const f0_v0 = (f0_r0 === "Exposure" || f0_r0 === "Exploration" || f0_r0 === "Greedy" || f0_r0 === "Complete") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_selectionRun(o0, "selectedCount"); const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_selectionRun(o0, "selectedKeys"); const f0_v2 = ((v1: unknown): Record<string, boolean> | undefined => { if (typeof v1 !== "object" || v1 === null || Array.isArray(v1)) return undefined; const o1 = v1 as Record<string, unknown>; const out1: Record<string, boolean> = Object.create(null); if (Object.getPrototypeOf(o1) !== null && Object.getPrototypeOf(o1) !== Object.prototype) return undefined; for (const k1 of Reflect.ownKeys(o1)) { if (typeof k1 !== "string") return undefined; if (!(!legacyMapKeys || k1.startsWith("$"))) return undefined; const r1 = adapter_field_selectionRun(o1, k1); const item1 = typeof r1 === "boolean" ? r1 : undefined; if (item1 === undefined) return undefined; out1[legacyMapKeys ? k1.slice(1) : k1] = item1; } return out1 as Record<string, boolean>; })(f0_r2); if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_selectionRun(o0, "usedPairs"); const f0_v3 = ((v1: unknown): Record<string, boolean> | undefined => { if (typeof v1 !== "object" || v1 === null || Array.isArray(v1)) return undefined; const o1 = v1 as Record<string, unknown>; const out1: Record<string, boolean> = Object.create(null); if (Object.getPrototypeOf(o1) !== null && Object.getPrototypeOf(o1) !== Object.prototype) return undefined; for (const k1 of Reflect.ownKeys(o1)) { if (typeof k1 !== "string") return undefined; if (!(!legacyMapKeys || k1.startsWith("$"))) return undefined; const r1 = adapter_field_selectionRun(o1, k1); const item1 = typeof r1 === "boolean" ? r1 : undefined; if (item1 === undefined) return undefined; out1[legacyMapKeys ? k1.slice(1) : k1] = item1; } return out1 as Record<string, boolean>; })(f0_r3); if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_selectionRun(o0, "byCity"); const f0_v4 = ((v1: unknown): Record<string, number> | undefined => { if (typeof v1 !== "object" || v1 === null || Array.isArray(v1)) return undefined; const o1 = v1 as Record<string, unknown>; const out1: Record<string, number> = Object.create(null); if (Object.getPrototypeOf(o1) !== null && Object.getPrototypeOf(o1) !== Object.prototype) return undefined; for (const k1 of Reflect.ownKeys(o1)) { if (typeof k1 !== "string") return undefined; if (!(!legacyMapKeys || k1.startsWith("$"))) return undefined; const r1 = adapter_field_selectionRun(o1, k1); const item1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (item1 === undefined) return undefined; out1[legacyMapKeys ? k1.slice(1) : k1] = item1; } return out1 as Record<string, number>; })(f0_r4); if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_selectionRun(o0, "proactive"); const f0_v5 = ((v1: unknown): Record<string, number> | undefined => { if (typeof v1 !== "object" || v1 === null || Array.isArray(v1)) return undefined; const o1 = v1 as Record<string, unknown>; const out1: Record<string, number> = Object.create(null); if (Object.getPrototypeOf(o1) !== null && Object.getPrototypeOf(o1) !== Object.prototype) return undefined; for (const k1 of Reflect.ownKeys(o1)) { if (typeof k1 !== "string") return undefined; if (!(!legacyMapKeys || k1.startsWith("$"))) return undefined; const r1 = adapter_field_selectionRun(o1, k1); const item1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (item1 === undefined) return undefined; out1[legacyMapKeys ? k1.slice(1) : k1] = item1; } return out1 as Record<string, number>; })(f0_r5); if (f0_v5 === undefined) return undefined; const f0_r6 = adapter_field_selectionRun(o0, "contribution"); const f0_v6 = ((v1: unknown): Record<string, number> | undefined => { if (typeof v1 !== "object" || v1 === null || Array.isArray(v1)) return undefined; const o1 = v1 as Record<string, unknown>; const out1: Record<string, number> = Object.create(null); if (Object.getPrototypeOf(o1) !== null && Object.getPrototypeOf(o1) !== Object.prototype) return undefined; for (const k1 of Reflect.ownKeys(o1)) { if (typeof k1 !== "string") return undefined; if (!(!legacyMapKeys || k1.startsWith("$"))) return undefined; const r1 = adapter_field_selectionRun(o1, k1); const item1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (item1 === undefined) return undefined; out1[legacyMapKeys ? k1.slice(1) : k1] = item1; } return out1 as Record<string, number>; })(f0_r6); if (f0_v6 === undefined) return undefined; const f0_r7 = adapter_field_selectionRun(o0, "greedyBound"); const f0_v7 = typeof f0_r7 === "number" && Number.isSafeInteger(f0_r7) ? f0_r7 + 0 : undefined; if (f0_v7 === undefined) return undefined; const f0_r8 = adapter_field_selectionRun(o0, "refusals"); const f0_v8 = ((v1: unknown): SelectionRefusal[] | undefined => { if (!Array.isArray(v1)) return undefined; const out1: SelectionRefusal[] = new Array(v1.length); for (let i1 = 0; i1 < v1.length; i1++) { const r1 = adapter_field_selectionRun(v1, i1); const item1 = parse_SelectionRefusal(r1); if (item1 === undefined) return undefined; out1[i1] = item1; } return out1; })(f0_r8); if (f0_v8 === undefined) return undefined; return { phase: f0_v0, selectedCount: f0_v1, selectedKeys: f0_v2, usedPairs: f0_v3, byCity: f0_v4, proactive: f0_v5, contribution: f0_v6, greedyBound: f0_v7, refusals: f0_v8 }; };
    const parsed: SelectionRun | undefined = parse_SelectionRun(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): SelectionRun {
  //@ ensures inv(\result)
  return initial;
}

/** Decode versioned local storage or a state written by Vibestack 0.3.4 and earlier. @throws {never} */
//@ skip
export function parseStoredState(x: unknown): SelectionRun | undefined {
  try {
    return Array.isArray(x) && x.length === 2 && x[0] === "vibestack.state/1"
      ? parseState(x[1]) : parseLegacyState(x);
  } catch {
    return undefined;
  }
}

/** Record the format of string map keys in generated Machine storage. @throws {never} */
//@ skip
export function encodeStoredState(current: SelectionRun): string {
  return JSON.stringify(["vibestack.state/1", current]);
}

/** What a map holds for a key, or `otherwise` if it holds nothing for it. @throws {never} */
//@ pure
export function lookup0_selectionRun(m: Record<string, number>, k: string, otherwise: number): number {
  const key = k;
  return Object.hasOwn(m, key) ? (m[key] as number) : otherwise;
}

/** What a map holds for a key, or `otherwise` if it holds nothing for it. @throws {never} */
//@ pure
export function lookup1_selectionRun(m: Record<string, boolean>, k: string, otherwise: boolean): boolean {
  const key = k;
  return Object.hasOwn(m, key) ? (m[key] as boolean) : otherwise;
}

/** A prototype-free map holding the given entries, safe for any string key including `__proto__` and `constructor`. @throws {never} */
export function mapNew_selectionRun<K extends string | number, V>(entries?: readonly (readonly [K, V])[]): Record<K, V> {
  const m = Object.create(null) as Record<K, V>;
  if (entries) for (const [k, v] of entries) m[k] = v;
  return m;
}

/** Copy a map with one key set, keeping a null prototype so no key can touch `Object.prototype`. @throws {never} */
export function mapPut_selectionRun<K extends string | number, V>(m: Record<K, V>, k: NoInfer<K>, v: NoInfer<V>): Record<K, V> {
  const next = Object.assign(Object.create(null), m) as Record<K, V>;
  next[k] = v;
  return next;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_selectionRun(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}
