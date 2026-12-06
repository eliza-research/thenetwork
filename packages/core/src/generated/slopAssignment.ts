// GENERATED from spec/slopAssignment.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Assign a date proposal without filling a member’s inbox / Assignment opens each configured round once in order (spec/slopAssignment.md) */
export type AssignmentPhase = "NotConfigured" | "BetweenRounds" | "InRound" | "Finished";
/** Story: Assign a date proposal without filling a member’s inbox / Assignment opens each configured round once in order (spec/slopAssignment.md) */
export interface AssignmentRun { phase: AssignmentPhase; round: number; totalRounds: number; baseRounds: number; proposed: number; usedPairs: Record<string, boolean>; usedInRound: Record<string, boolean>; memberCounts: Record<string, number> }

/** One variant per transition in the spec. */
export type Event =
  | { type: "configureAssignment"; totalRounds: number; baseRounds: number }
  | { type: "openRound" }
  | { type: "closeRound" }
  | { type: "reservePair"; pairKey: string; memberA: string; memberB: string; withinBackupDegree: boolean };

/** Story: Assign a date proposal without filling a member’s inbox / Assignment opens each configured round once in order (spec/slopAssignment.md) */
export const initial: AssignmentRun = { phase: "NotConfigured", round: 0, totalRounds: 0, baseRounds: 0, proposed: 0, usedPairs: mapNew_slopAssignment<string, boolean>(), usedInRound: mapNew_slopAssignment<string, boolean>(), memberCounts: mapNew_slopAssignment<string, number>() };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: AssignmentRun): boolean {
  return alwaysRoundWithinAllocation(current) && alwaysProposalCountIsNonnegative(current);
}

/** Story: Assign a date proposal without filling a member’s inbox / Assignment opens each configured round once in order (spec/slopAssignment.md) @throws {never} */
//@ pure
export function canConfigureAssignment(s: AssignmentRun, totalRounds: number, baseRounds: number): boolean {
  return s.phase === "NotConfigured" && totalRounds >= 0 && baseRounds >= 0 && baseRounds <= totalRounds;
}

/** Story: Assign a date proposal without filling a member’s inbox / Assignment opens each configured round once in order (spec/slopAssignment.md) @throws {never} */
//@ pure
export function configureAssignment(s: AssignmentRun, totalRounds: number, baseRounds: number): AssignmentRun {
  //@ ensures (inv(s) && canConfigureAssignment(s, totalRounds, baseRounds)) ==> alwaysRoundWithinAllocation(\result)
  //@ ensures (inv(s) && canConfigureAssignment(s, totalRounds, baseRounds)) ==> alwaysProposalCountIsNonnegative(\result)
  //@ ensures (inv(s) && canConfigureAssignment(s, totalRounds, baseRounds)) ==> stepOnlyOpeningAdvancesRound(s, "configureAssignment", \result)
  //@ ensures (inv(s) && canConfigureAssignment(s, totalRounds, baseRounds)) ==> stepOnlyReservationCountsProposal(s, "configureAssignment", \result)
  //@ ensures (inv(s) && canConfigureAssignment(s, totalRounds, baseRounds)) ==> stepFinishedStaysFinished(s, \result)
  return { ...s, totalRounds: totalRounds, baseRounds: baseRounds, phase: totalRounds === 0 ? "Finished" : "BetweenRounds" };
}

/** Story: Assign a date proposal without filling a member’s inbox / Assignment opens each configured round once in order (spec/slopAssignment.md) @throws {never} */
//@ pure
export function canOpenRound(s: AssignmentRun): boolean {
  return s.phase === "BetweenRounds" && s.round < s.totalRounds;
}

/** Story: Assign a date proposal without filling a member’s inbox / Assignment opens each configured round once in order (spec/slopAssignment.md) @throws {never} */
//@ pure
export function openRound(s: AssignmentRun): AssignmentRun {
  //@ ensures (inv(s) && canOpenRound(s)) ==> alwaysRoundWithinAllocation(\result)
  //@ ensures (inv(s) && canOpenRound(s)) ==> alwaysProposalCountIsNonnegative(\result)
  //@ ensures (inv(s) && canOpenRound(s)) ==> stepOnlyOpeningAdvancesRound(s, "openRound", \result)
  //@ ensures (inv(s) && canOpenRound(s)) ==> stepOnlyReservationCountsProposal(s, "openRound", \result)
  //@ ensures (inv(s) && canOpenRound(s)) ==> stepFinishedStaysFinished(s, \result)
  return { ...s, phase: "InRound", round: exact_slopAssignment(s.round + 1), usedInRound: mapNew_slopAssignment<string, boolean>() };
}

/** Story: Assign a date proposal without filling a member’s inbox / Assignment opens each configured round once in order (spec/slopAssignment.md) @throws {never} */
//@ pure
export function canCloseRound(s: AssignmentRun): boolean {
  return s.phase === "InRound";
}

/** Story: Assign a date proposal without filling a member’s inbox / Assignment opens each configured round once in order (spec/slopAssignment.md) @throws {never} */
//@ pure
export function closeRound(s: AssignmentRun): AssignmentRun {
  //@ ensures (inv(s) && canCloseRound(s)) ==> alwaysRoundWithinAllocation(\result)
  //@ ensures (inv(s) && canCloseRound(s)) ==> alwaysProposalCountIsNonnegative(\result)
  //@ ensures (inv(s) && canCloseRound(s)) ==> stepOnlyOpeningAdvancesRound(s, "closeRound", \result)
  //@ ensures (inv(s) && canCloseRound(s)) ==> stepOnlyReservationCountsProposal(s, "closeRound", \result)
  //@ ensures (inv(s) && canCloseRound(s)) ==> stepFinishedStaysFinished(s, \result)
  return { ...s, phase: s.round === s.totalRounds ? "Finished" : "BetweenRounds" };
}

/** Story: Assign a date proposal without filling a member’s inbox / Assignment opens each configured round once in order (spec/slopAssignment.md) @throws {never} */
//@ pure
export function alwaysRoundWithinAllocation(s: AssignmentRun): boolean {
  return s.round >= 0 && s.round <= s.totalRounds && s.baseRounds >= 0 && s.baseRounds <= s.totalRounds && (!(s.phase === "NotConfigured") || s.round === 0) && (!(s.phase === "BetweenRounds") || s.round < s.totalRounds) && (!(s.phase === "InRound") || s.round > 0) && (!(s.phase === "Finished") || s.round === s.totalRounds);
}

/** Story: Assign a date proposal without filling a member’s inbox / Assignment opens each configured round once in order (spec/slopAssignment.md) @throws {never} */
//@ pure
export function stepOnlyOpeningAdvancesRound(before: AssignmentRun, via: string, after: AssignmentRun): boolean {
  return via === "openRound" ? after.round === exact_slopAssignment(before.round + 1) : after.round === before.round;
}

/** Story: Assign a date proposal without filling a member’s inbox / Each pair can be reserved once and each member can participate once per round (spec/slopAssignment.md) @throws {never} */
//@ pure
export function isMarked(flags: Record<string, boolean>, key: string): boolean {
  return lookup0_slopAssignment(flags, key, false);
}

/** Story: Assign a date proposal without filling a member’s inbox / Each pair can be reserved once and each member can participate once per round (spec/slopAssignment.md) @throws {never} */
//@ pure
export function memberCount(counts: Record<string, number>, member: string): number {
  return lookup1_slopAssignment(counts, member, 0);
}

/** Story: Assign a date proposal without filling a member’s inbox / Each pair can be reserved once and each member can participate once per round (spec/slopAssignment.md) @throws {never} */
//@ pure
export function canReservePair(s: AssignmentRun, pairKey: string, memberA: string, memberB: string, withinBackupDegree: boolean): boolean {
  return s.phase === "InRound" && !isMarked(s.usedPairs, pairKey) && !isMarked(s.usedInRound, memberA) && !isMarked(s.usedInRound, memberB) && memberCount(s.memberCounts, memberA) < s.round && memberCount(s.memberCounts, memberB) < s.round && (s.round <= s.baseRounds || withinBackupDegree);
}

/** Story: Assign a date proposal without filling a member’s inbox / Each pair can be reserved once and each member can participate once per round (spec/slopAssignment.md) @throws {never} */
//@ pure
export function incrementMember(counts: Record<string, number>, member: string): Record<string, number> {
  return mapPut_slopAssignment(counts, member, exact_slopAssignment(memberCount(counts, member) + 1));
}

/** Story: Assign a date proposal without filling a member’s inbox / Each pair can be reserved once and each member can participate once per round (spec/slopAssignment.md) @throws {never} */
//@ pure
export function reservePair(s: AssignmentRun, pairKey: string, memberA: string, memberB: string, withinBackupDegree: boolean): AssignmentRun {
  //@ ensures (inv(s) && canReservePair(s, pairKey, memberA, memberB, withinBackupDegree)) ==> alwaysRoundWithinAllocation(\result)
  //@ ensures (inv(s) && canReservePair(s, pairKey, memberA, memberB, withinBackupDegree)) ==> alwaysProposalCountIsNonnegative(\result)
  //@ ensures (inv(s) && canReservePair(s, pairKey, memberA, memberB, withinBackupDegree)) ==> stepOnlyOpeningAdvancesRound(s, "reservePair", \result)
  //@ ensures (inv(s) && canReservePair(s, pairKey, memberA, memberB, withinBackupDegree)) ==> stepOnlyReservationCountsProposal(s, "reservePair", \result)
  //@ ensures (inv(s) && canReservePair(s, pairKey, memberA, memberB, withinBackupDegree)) ==> stepFinishedStaysFinished(s, \result)
  const local_0 = incrementMember(s.memberCounts, memberA);
  return { ...s, proposed: exact_slopAssignment(s.proposed + 1), usedPairs: mapPut_slopAssignment(s.usedPairs, pairKey, true), usedInRound: mapPut_slopAssignment(mapPut_slopAssignment(s.usedInRound, memberA, true), memberB, true), memberCounts: incrementMember(local_0, memberB) };
}

/** Story: Assign a date proposal without filling a member’s inbox / Each pair can be reserved once and each member can participate once per round (spec/slopAssignment.md) @throws {never} */
//@ pure
export function alwaysProposalCountIsNonnegative(s: AssignmentRun): boolean {
  return s.proposed >= 0;
}

/** Story: Assign a date proposal without filling a member’s inbox / Each pair can be reserved once and each member can participate once per round (spec/slopAssignment.md) @throws {never} */
//@ pure
export function stepOnlyReservationCountsProposal(before: AssignmentRun, via: string, after: AssignmentRun): boolean {
  return via === "reservePair" ? after.proposed === exact_slopAssignment(before.proposed + 1) : after.proposed === before.proposed;
}

/** Story: Assign a date proposal without filling a member’s inbox / Each pair can be reserved once and each member can participate once per round (spec/slopAssignment.md) @throws {never} */
//@ pure
export function stepFinishedStaysFinished(before: AssignmentRun, after: AssignmentRun): boolean {
  return !(before.phase === "Finished") || after.phase === "Finished";
}

/** Story: Assign a date proposal without filling a member’s inbox / Each pair can be reserved once and each member can participate once per round (spec/slopAssignment.md) @throws {never} */
//@ pure
export function sometimesAssigned(s: AssignmentRun): boolean {
  return s.proposed > 0;
}

/** Story: Assign a date proposal without filling a member’s inbox / Each pair can be reserved once and each member can participate once per round (spec/slopAssignment.md) @throws {never} */
//@ pure
export function sometimesBackupRound(s: AssignmentRun): boolean {
  return s.phase === "InRound" && s.round > s.baseRounds;
}

/** Story: Measure how many Slop members scammers reach / Count each real recipient once after a reveal (spec/slopAssignment.md) @throws {never} */
//@ pure
export function slopScammerContactCounts(revealed: boolean, realRecipient: boolean): boolean {
  return revealed && realRecipient;
}

/** Story: Measure how many Slop members scammers reach / An even cohort averages its two middle reach counts (spec/slopAssignment.md) @throws {never} */
//@ pure
export function slopScammerMedianReachTwice(orderedReach: number[]): number {
  const local_1 = orderedReach.length;
  return local_1 === 0 ? 0 : exact_slopAssignment(nthOr0_slopAssignment(orderedReach, quotient_slopAssignment(exact_slopAssignment(local_1 - 1), 2), 0) + nthOr0_slopAssignment(orderedReach, quotient_slopAssignment(local_1, 2), 0));
}

/** Story: Measure how many Slop members scammers reach / An even cohort averages its two middle reach counts (spec/slopAssignment.md) @throws {never} */
//@ pure
export function lawSlopSingleScammerKeepsReach(contactCount: number): boolean {
  //@ ensures \result === true
  return slopScammerMedianReachTwice(([contactCount] as number[])) === exact_slopAssignment(2 * contactCount);
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: AssignmentRun, event: Event): boolean {
  if (event.type === "configureAssignment") return canConfigureAssignment(current, event.totalRounds, event.baseRounds);
  if (event.type === "openRound") return canOpenRound(current);
  if (event.type === "closeRound") return canCloseRound(current);
  if (event.type === "reservePair") return canReservePair(current, event.pairKey, event.memberA, event.memberB, event.withinBackupDegree);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: AssignmentRun, event: Event): AssignmentRun {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "configureAssignment") return canConfigureAssignment(current, event.totalRounds, event.baseRounds) ? configureAssignment(current, event.totalRounds, event.baseRounds) : current;
  if (event.type === "openRound") return canOpenRound(current) ? openRound(current) : current;
  if (event.type === "closeRound") return canCloseRound(current) ? closeRound(current) : current;
  if (event.type === "reservePair") return canReservePair(current, event.pairKey, event.memberA, event.memberB, event.withinBackupDegree) ? reservePair(current, event.pairKey, event.memberA, event.memberB, event.withinBackupDegree) : current;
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
    if (type === "configureAssignment") { const r0 = Object.hasOwn(raw, "totalRounds") ? raw["totalRounds"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "baseRounds") ? raw["baseRounds"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; return { type: "configureAssignment", totalRounds: p0, baseRounds: p1 }; }
    if (type === "openRound") return { type: "openRound" };
    if (type === "closeRound") return { type: "closeRound" };
    if (type === "reservePair") { const r0 = Object.hasOwn(raw, "pairKey") ? raw["pairKey"] : undefined; const p0 = typeof r0 === "string" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "memberA") ? raw["memberA"] : undefined; const p1 = typeof r1 === "string" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "memberB") ? raw["memberB"] : undefined; const p2 = typeof r2 === "string" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "withinBackupDegree") ? raw["withinBackupDegree"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; return { type: "reservePair", pairKey: p0, memberA: p1, memberB: p2, withinBackupDegree: p3 }; }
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
export function parseState(x: unknown): AssignmentRun | undefined {
  return adapter_state_slopAssignment(x, false);
}

/** Decode state persisted by Vibestack 0.3.4 and earlier, where every string map key has one extra "$". @throws {never} */
//@ skip
export function parseLegacyState(x: unknown): AssignmentRun | undefined {
  return adapter_state_slopAssignment(x, true);
}

//@ skip
function adapter_state_slopAssignment(x: unknown, legacyMapKeys: boolean): AssignmentRun | undefined {
  try {
    const parse_AssignmentRun = (v: unknown): AssignmentRun | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Object.keys(o0).length !== 8) return undefined; const f0_r0 = Object.hasOwn(o0, "phase") ? o0["phase"] : undefined; const f0_v0 = (f0_r0 === "NotConfigured" || f0_r0 === "BetweenRounds" || f0_r0 === "InRound" || f0_r0 === "Finished") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "round") ? o0["round"] : undefined; const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "totalRounds") ? o0["totalRounds"] : undefined; const f0_v2 = typeof f0_r2 === "number" && Number.isSafeInteger(f0_r2) ? f0_r2 + 0 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "baseRounds") ? o0["baseRounds"] : undefined; const f0_v3 = typeof f0_r3 === "number" && Number.isSafeInteger(f0_r3) ? f0_r3 + 0 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "proposed") ? o0["proposed"] : undefined; const f0_v4 = typeof f0_r4 === "number" && Number.isSafeInteger(f0_r4) ? f0_r4 + 0 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = Object.hasOwn(o0, "usedPairs") ? o0["usedPairs"] : undefined; const f0_v5 = ((v1: unknown): Record<string, boolean> | undefined => { if (typeof v1 !== "object" || v1 === null || Array.isArray(v1)) return undefined; const o1 = v1 as Record<string, unknown>; const out1: Record<string, boolean> = Object.create(null); for (const k1 of Object.keys(o1)) { if (!(!legacyMapKeys || k1.startsWith("$"))) return undefined; const r1 = o1[k1]; const item1 = typeof r1 === "boolean" ? r1 : undefined; if (item1 === undefined) return undefined; out1[legacyMapKeys ? k1.slice(1) : k1] = item1; } return out1 as Record<string, boolean>; })(f0_r5); if (f0_v5 === undefined) return undefined; const f0_r6 = Object.hasOwn(o0, "usedInRound") ? o0["usedInRound"] : undefined; const f0_v6 = ((v1: unknown): Record<string, boolean> | undefined => { if (typeof v1 !== "object" || v1 === null || Array.isArray(v1)) return undefined; const o1 = v1 as Record<string, unknown>; const out1: Record<string, boolean> = Object.create(null); for (const k1 of Object.keys(o1)) { if (!(!legacyMapKeys || k1.startsWith("$"))) return undefined; const r1 = o1[k1]; const item1 = typeof r1 === "boolean" ? r1 : undefined; if (item1 === undefined) return undefined; out1[legacyMapKeys ? k1.slice(1) : k1] = item1; } return out1 as Record<string, boolean>; })(f0_r6); if (f0_v6 === undefined) return undefined; const f0_r7 = Object.hasOwn(o0, "memberCounts") ? o0["memberCounts"] : undefined; const f0_v7 = ((v1: unknown): Record<string, number> | undefined => { if (typeof v1 !== "object" || v1 === null || Array.isArray(v1)) return undefined; const o1 = v1 as Record<string, unknown>; const out1: Record<string, number> = Object.create(null); for (const k1 of Object.keys(o1)) { if (!(!legacyMapKeys || k1.startsWith("$"))) return undefined; const r1 = o1[k1]; const item1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (item1 === undefined) return undefined; out1[legacyMapKeys ? k1.slice(1) : k1] = item1; } return out1 as Record<string, number>; })(f0_r7); if (f0_v7 === undefined) return undefined; return { phase: f0_v0, round: f0_v1, totalRounds: f0_v2, baseRounds: f0_v3, proposed: f0_v4, usedPairs: f0_v5, usedInRound: f0_v6, memberCounts: f0_v7 }; };
    const parsed: AssignmentRun | undefined = parse_AssignmentRun(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): AssignmentRun {
  //@ ensures inv(\result)
  return initial;
}

/** Decode versioned local storage or a state written by Vibestack 0.3.4 and earlier. @throws {never} */
//@ skip
export function parseStoredState(x: unknown): AssignmentRun | undefined {
  try {
    return Array.isArray(x) && x.length === 2 && x[0] === "vibestack.state/1"
      ? parseState(x[1]) : parseLegacyState(x);
  } catch {
    return undefined;
  }
}

/** Record the format of string map keys in generated Machine storage. @throws {never} */
//@ skip
export function encodeStoredState(current: AssignmentRun): string {
  return JSON.stringify(["vibestack.state/1", current]);
}

/** What a map holds for a key, or `otherwise` if it holds nothing for it. @throws {never} */
//@ pure
export function lookup0_slopAssignment(m: Record<string, boolean>, k: string, otherwise: boolean): boolean {
  const key = k;
  return Object.hasOwn(m, key) ? m[key] : otherwise;
}

/** What a map holds for a key, or `otherwise` if it holds nothing for it. @throws {never} */
//@ pure
export function lookup1_slopAssignment(m: Record<string, number>, k: string, otherwise: number): number {
  const key = k;
  return Object.hasOwn(m, key) ? m[key] : otherwise;
}

/** The element at index `i`, or `otherwise` if outside the list. @throws {never} */
//@ pure
export function nthOr0_slopAssignment(xs: number[], i: number, otherwise: number): number {
  return 0 <= i && i < xs.length ? xs[i] : otherwise;
}

/** A prototype-free map holding the given entries, safe for any string key including `__proto__` and `constructor`. @throws {never} */
export function mapNew_slopAssignment<K extends string | number, V>(entries?: readonly (readonly [K, V])[]): Record<K, V> {
  const m = Object.create(null) as Record<K, V>;
  if (entries) for (const [k, v] of entries) m[k] = v;
  return m;
}

/** Copy a map with one key set, keeping a null prototype so no key can touch `Object.prototype`. @throws {never} */
export function mapPut_slopAssignment<K extends string | number, V>(m: Record<K, V>, k: K, v: V): Record<K, V> {
  const next = Object.assign(Object.create(null), m) as Record<K, V>;
  next[k] = v;
  return next;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_slopAssignment(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError(`an integer result is ${n}, beyond 2^53, where TypeScript cannot hold it exactly`);
  return n === 0 ? 0 : n;
}

/** Whole-number division as Quint does it: towards zero. */
//@ pure
export function quotient_slopAssignment(a: number, b: number): number {
  //@ requires b !== 0
  if (b === 0) throw new RangeError(`${a} cannot be divided by zero`);
  return (a < 0 === b < 0 ? 1 : -1) * Math.floor(Math.abs(a) / Math.abs(b)) + 0;
}
