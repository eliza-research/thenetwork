// GENERATED from spec/groupFormation.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Form a compatible group and keep eligible backups / Only eligible adults enter the group search (spec/groupFormation.md) */
export type FormationPhase = "AwaitingPool" | "Forming" | "PrimaryChosen" | "RankingAlternates" | "Finished";
/** Story: Form a compatible group and keep eligible backups / Only eligible adults enter the group search (spec/groupFormation.md) */
export interface Formation { phase: FormationPhase; hostRequired: boolean; primary: string[]; alternates: string[]; alternateLimit: number; circle: CircleEvidence; circleLimits: CircleLimits }
/** Story: Form a compatible group and keep eligible backups / A primary circle values every pair and keeps a narrow standing spread (spec/groupFormation.md) */
export interface CircleEvidence { size: number; lowestPairValue: number; pairValueTotal: number; pairCount: number; standingLow: number; standingHigh: number; uncertaintyTotal: number }
/** Story: Form a compatible group and keep eligible backups / A primary circle values every pair and keeps a narrow standing spread (spec/groupFormation.md) */
export interface CircleLimits { minimum: number; maximum: number; pairFloor: number; parityBand: number }

/** One variant per transition in the spec. */
export type Event =
  | { type: "startSearch"; forcedEligible: boolean; hostRequired: boolean }
  | { type: "choosePrimary"; members: string[]; meetsMinimum: boolean; hasHost: boolean; circle: CircleEvidence; circleLimits: CircleLimits }
  | { type: "openAlternates"; alternateLimit: number }
  | { type: "reserveAlternate"; member: string; compatible: boolean; sameCityOverlap: boolean; pairedWithReserved: boolean }
  | { type: "finishGroup" };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/groupFormation.md","transitions":{"startSearch":"Story: Form a compatible group and keep eligible backups / Only eligible adults enter the group search","choosePrimary":"Story: Form a compatible group and keep eligible backups / A primary group has a common place and meets its requirements","openAlternates":"Story: Form a compatible group and keep eligible backups / An alternate can join the primary group in its city","reserveAlternate":"Story: Form a compatible group and keep eligible backups / An alternate can join the primary group in its city","finishGroup":"Story: Form a compatible group and keep eligible backups / An alternate can join the primary group in its city"},"guards":{"startSearch":"Story: Form a compatible group and keep eligible backups / Only eligible adults enter the group search","choosePrimary":"Story: Form a compatible group and keep eligible backups / A primary group has a common place and meets its requirements","openAlternates":"Story: Form a compatible group and keep eligible backups / An alternate can join the primary group in its city","reserveAlternate":"Story: Form a compatible group and keep eligible backups / An alternate can join the primary group in its city","finishGroup":"Story: Form a compatible group and keep eligible backups / An alternate can join the primary group in its city"},"schemas":{"FormationPhase":"Story: Form a compatible group and keep eligible backups / Only eligible adults enter the group search","Formation":"Story: Form a compatible group and keep eligible backups / Only eligible adults enter the group search","CircleEvidence":"Story: Form a compatible group and keep eligible backups / A primary circle values every pair and keeps a narrow standing spread","CircleLimits":"Story: Form a compatible group and keep eligible backups / A primary circle values every pair and keeps a narrow standing spread"}};

/** Story: Form a compatible group and keep eligible backups / Only eligible adults enter the group search (spec/groupFormation.md) */
export const initial: Formation = { phase: "AwaitingPool", hostRequired: false, primary: ([] as string[]), alternates: ([] as string[]), alternateLimit: 0, circle: ({ size: 0, lowestPairValue: 0, pairValueTotal: 0, pairCount: 0, standingLow: 0, standingHigh: 0, uncertaintyTotal: 0 } as CircleEvidence), circleLimits: ({ minimum: 0, maximum: 0, pairFloor: 0, parityBand: 0 } as CircleLimits) };
/** Story: Form a compatible group and keep eligible backups / A member's share of a circle is highest when the circle is a clique (spec/groupFormation.md) */
export const circleShareScale: number = 1000;
/** Story: Grow circles that fit and keep crews together / An earlier circle is tried before new triangles (spec/groupFormation.md) */
export const circleRepeatWindowDays: number = 21;

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: Formation): boolean {
  return alwaysPrimaryRequiredAfterSearch(current) && alwaysPrimaryCircleCoherent(current) && alwaysAlternateLimitHolds(current);
}

/** Story: Form a compatible group and keep eligible backups / Only eligible adults enter the group search (spec/groupFormation.md) @throws {never} */
//@ pure
export function canStartSearch(g: Formation, forcedEligible: boolean): boolean {
  return g.phase === "AwaitingPool" && forcedEligible;
}

/** Story: Form a compatible group and keep eligible backups / Only eligible adults enter the group search (spec/groupFormation.md) @throws {never} */
//@ pure
export function startSearch(g: Formation, forcedEligible: boolean, hostRequired: boolean): Formation {
  //@ ensures (inv(g) && canStartSearch(g, forcedEligible)) ==> alwaysPrimaryRequiredAfterSearch(\result)
  //@ ensures (inv(g) && canStartSearch(g, forcedEligible)) ==> alwaysPrimaryCircleCoherent(\result)
  //@ ensures (inv(g) && canStartSearch(g, forcedEligible)) ==> alwaysAlternateLimitHolds(\result)
  //@ ensures (inv(g) && canStartSearch(g, forcedEligible)) ==> stepFinishedStaysFinished(g, \result)
  return { ...g, phase: "Forming", hostRequired: hostRequired };
}

/** Story: Form a compatible group and keep eligible backups / Only eligible adults enter the group search (spec/groupFormation.md) @throws {never} */
//@ pure
export function poolEligible(ageEligible: boolean): boolean {
  return ageEligible;
}

/** Story: Form a compatible group and keep eligible backups / A primary group has a common place and meets its requirements (spec/groupFormation.md) @throws {never} */
//@ pure
export function groupLocationAllowed(hasOverlap: boolean, requiresCity: boolean, matchingCity: boolean): boolean {
  return hasOverlap && (!requiresCity || matchingCity);
}

/** Story: Form a compatible group and keep eligible backups / A primary group has a common place and meets its requirements (spec/groupFormation.md) @throws {never} */
//@ pure
export function primaryAllowed(g: Formation, meetsMinimum: boolean, hasHost: boolean): boolean {
  return g.phase === "Forming" && meetsMinimum && (!g.hostRequired || hasHost);
}

/** Story: Form a compatible group and keep eligible backups / A primary group has a common place and meets its requirements (spec/groupFormation.md) @throws {never} */
//@ pure
export function canChoosePrimary(g: Formation, members: string[], meetsMinimum: boolean, hasHost: boolean, circle: CircleEvidence, circleLimits: CircleLimits): boolean {
  return members.length > 0 && circle.size === members.length && circleCoherent(circle, circleLimits.minimum, circleLimits.maximum, circleLimits.pairFloor, circleLimits.parityBand) && primaryAllowed(g, meetsMinimum, hasHost);
}

/** Story: Form a compatible group and keep eligible backups / A primary group has a common place and meets its requirements (spec/groupFormation.md) @throws {never} */
//@ pure
export function choosePrimary(g: Formation, members: string[], meetsMinimum: boolean, hasHost: boolean, circle: CircleEvidence, circleLimits: CircleLimits): Formation {
  //@ ensures (inv(g) && canChoosePrimary(g, members, meetsMinimum, hasHost, circle, circleLimits)) ==> alwaysPrimaryRequiredAfterSearch(\result)
  //@ ensures (inv(g) && canChoosePrimary(g, members, meetsMinimum, hasHost, circle, circleLimits)) ==> alwaysPrimaryCircleCoherent(\result)
  //@ ensures (inv(g) && canChoosePrimary(g, members, meetsMinimum, hasHost, circle, circleLimits)) ==> alwaysAlternateLimitHolds(\result)
  //@ ensures (inv(g) && canChoosePrimary(g, members, meetsMinimum, hasHost, circle, circleLimits)) ==> stepFinishedStaysFinished(g, \result)
  return { ...g, phase: "PrimaryChosen", primary: members, circle: circle, circleLimits: circleLimits };
}

/** Story: Form a compatible group and keep eligible backups / A primary group has a common place and meets its requirements (spec/groupFormation.md) @throws {never} */
//@ pure
export function alwaysPrimaryRequiredAfterSearch(g: Formation): boolean {
  return !(g.phase === "PrimaryChosen" || g.phase === "RankingAlternates" || g.phase === "Finished") || g.primary.length > 0;
}

/** Story: Form a compatible group and keep eligible backups / A primary circle values every pair and keeps a narrow standing spread (spec/groupFormation.md) @throws {never} */
//@ pure
export function circleCoherent(e: CircleEvidence, minimum: number, maximum: number, pairFloor: number, parityBand: number): boolean {
  return e.size >= 1 && minimum <= e.size && e.size <= maximum && e.pairCount === quotient_groupFormation(exact_groupFormation(e.size * exact_groupFormation(e.size - 1)), 2) && (e.pairCount === 0 || (e.lowestPairValue >= 0 && e.lowestPairValue >= pairFloor && e.pairValueTotal >= exact_groupFormation(pairFloor * e.pairCount))) && e.uncertaintyTotal >= 0 && e.standingLow <= e.standingHigh && exact_groupFormation(e.standingHigh - e.standingLow) <= exact_groupFormation(parityBand + e.uncertaintyTotal);
}

/** Story: Form a compatible group and keep eligible backups / A primary circle values every pair and keeps a narrow standing spread (spec/groupFormation.md) @throws {never} */
//@ pure
export function alwaysPrimaryCircleCoherent(g: Formation): boolean {
  return !(g.phase === "PrimaryChosen" || g.phase === "RankingAlternates" || g.phase === "Finished") || (g.circle.size === g.primary.length && circleCoherent(g.circle, g.circleLimits.minimum, g.circleLimits.maximum, g.circleLimits.pairFloor, g.circleLimits.parityBand));
}

/** Story: Form a compatible group and keep eligible backups / A primary circle values every pair and keeps a narrow standing spread (spec/groupFormation.md) @throws {never} */
//@ pure
export function sometimesPairCircleChosen(g: Formation): boolean {
  return g.phase === "PrimaryChosen" && g.circle.size === 2;
}

/** Story: Form a compatible group and keep eligible backups / A member's share of a circle is highest when the circle is a clique (spec/groupFormation.md) @throws {never} */
//@ pure
export function circleMemberShare(neighbours: number, circleSize: number): number {
  const local_0 = neighbours < 0 ? 0 : (neighbours > exact_groupFormation(circleSize - 1) ? exact_groupFormation(circleSize - 1) : neighbours);
  return circleSize <= 0 ? 0 : quotient_groupFormation(exact_groupFormation(circleShareScale * local_0), circleSize);
}

/** Story: Form a compatible group and keep eligible backups / A member's share of a circle is highest when the circle is a clique (spec/groupFormation.md) @throws {never} */
//@ pure
export function lawCliqueShareIsHighest(neighbours: number, circleSize: number): boolean {
  //@ ensures \result === true
  return circleMemberShare(neighbours, circleSize) <= circleMemberShare(exact_groupFormation(circleSize - 1), circleSize);
}

/** Story: Form a compatible group and keep eligible backups / An alternate can join the primary group in its city (spec/groupFormation.md) @throws {never} */
//@ pure
export function alternateAllowed(alreadyPrimary: boolean, compatible: boolean, sameCityOverlap: boolean): boolean {
  return !alreadyPrimary && compatible && sameCityOverlap;
}

/** Story: Form a compatible group and keep eligible backups / An alternate can join the primary group in its city (spec/groupFormation.md) @throws {never} */
//@ pure
export function canOpenAlternates(g: Formation, alternateLimit: number): boolean {
  return g.phase === "PrimaryChosen" && alternateLimit >= 0;
}

/** Story: Form a compatible group and keep eligible backups / An alternate can join the primary group in its city (spec/groupFormation.md) @throws {never} */
//@ pure
export function openAlternates(g: Formation, alternateLimit: number): Formation {
  //@ ensures (inv(g) && canOpenAlternates(g, alternateLimit)) ==> alwaysPrimaryRequiredAfterSearch(\result)
  //@ ensures (inv(g) && canOpenAlternates(g, alternateLimit)) ==> alwaysPrimaryCircleCoherent(\result)
  //@ ensures (inv(g) && canOpenAlternates(g, alternateLimit)) ==> alwaysAlternateLimitHolds(\result)
  //@ ensures (inv(g) && canOpenAlternates(g, alternateLimit)) ==> stepFinishedStaysFinished(g, \result)
  return { ...g, phase: "RankingAlternates", alternateLimit: alternateLimit };
}

/** Story: Form a compatible group and keep eligible backups / An alternate can join the primary group in its city (spec/groupFormation.md) @throws {never} */
//@ pure
export function canReserveAlternate(g: Formation, member: string, compatible: boolean, sameCityOverlap: boolean, pairedWithReserved: boolean): boolean {
  return g.phase === "RankingAlternates" && g.alternates.length < g.alternateLimit && !g.alternates.includes(member) && alternateAllowed(g.primary.includes(member), compatible && pairedWithReserved, sameCityOverlap);
}

/** Story: Form a compatible group and keep eligible backups / An alternate can join the primary group in its city (spec/groupFormation.md) @throws {never} */
//@ pure
export function reserveAlternate(g: Formation, member: string, compatible: boolean, sameCityOverlap: boolean, pairedWithReserved: boolean): Formation {
  //@ ensures (inv(g) && canReserveAlternate(g, member, compatible, sameCityOverlap, pairedWithReserved)) ==> alwaysPrimaryRequiredAfterSearch(\result)
  //@ ensures (inv(g) && canReserveAlternate(g, member, compatible, sameCityOverlap, pairedWithReserved)) ==> alwaysPrimaryCircleCoherent(\result)
  //@ ensures (inv(g) && canReserveAlternate(g, member, compatible, sameCityOverlap, pairedWithReserved)) ==> alwaysAlternateLimitHolds(\result)
  //@ ensures (inv(g) && canReserveAlternate(g, member, compatible, sameCityOverlap, pairedWithReserved)) ==> stepFinishedStaysFinished(g, \result)
  return { ...g, alternates: g.alternates.concat([member]) };
}

/** Story: Form a compatible group and keep eligible backups / An alternate can join the primary group in its city (spec/groupFormation.md) @throws {never} */
//@ pure
export function canFinishGroup(g: Formation): boolean {
  return g.phase === "RankingAlternates";
}

/** Story: Form a compatible group and keep eligible backups / An alternate can join the primary group in its city (spec/groupFormation.md) @throws {never} */
//@ pure
export function finishGroup(g: Formation): Formation {
  //@ ensures (inv(g) && canFinishGroup(g)) ==> alwaysPrimaryRequiredAfterSearch(\result)
  //@ ensures (inv(g) && canFinishGroup(g)) ==> alwaysPrimaryCircleCoherent(\result)
  //@ ensures (inv(g) && canFinishGroup(g)) ==> alwaysAlternateLimitHolds(\result)
  //@ ensures (inv(g) && canFinishGroup(g)) ==> stepFinishedStaysFinished(g, \result)
  return { ...g, phase: "Finished" };
}

/** Story: Form a compatible group and keep eligible backups / An alternate can join the primary group in its city (spec/groupFormation.md) @throws {never} */
//@ pure
export function alwaysAlternateLimitHolds(g: Formation): boolean {
  return g.alternates.length <= g.alternateLimit && (!(g.phase === "AwaitingPool" || g.phase === "Forming" || g.phase === "PrimaryChosen") || g.alternates.length === 0);
}

/** Story: Form a compatible group and keep eligible backups / An alternate can join the primary group in its city (spec/groupFormation.md) @throws {never} */
//@ pure
export function stepFinishedStaysFinished(before: Formation, after: Formation): boolean {
  return !(before.phase === "Finished") || after.phase === "Finished";
}

/** Story: Form a compatible group and keep eligible backups / An alternate can join the primary group in its city (spec/groupFormation.md) @throws {never} */
//@ pure
export function sometimesFinishedWithAlternate(g: Formation): boolean {
  return g.phase === "Finished" && g.alternates.length > 0;
}

/** Story: Grow circles that fit and keep crews together / An earlier circle is tried before new triangles (spec/groupFormation.md) @throws {never} */
//@ pure
export function circleSeedAllowed(circleSize: number, maximum: number, membersOpen: boolean, lowestPairValue: number, pairFloor: number, spreadAllowed: boolean): boolean {
  return 2 <= circleSize && circleSize <= maximum && membersOpen && lowestPairValue >= pairFloor && spreadAllowed;
}

/** Story: Grow circles that fit and keep crews together / An earlier circle is tried before new triangles (spec/groupFormation.md) @throws {never} */
//@ pure
export function lawAllowedSeedFitsTheCircle(circleSize: number, maximum: number, membersOpen: boolean, lowestPairValue: number, pairFloor: number, spreadAllowed: boolean): boolean {
  //@ ensures \result === true
  return !circleSeedAllowed(circleSize, maximum, membersOpen, lowestPairValue, pairFloor, spreadAllowed) || (lowestPairValue >= pairFloor && circleSize <= maximum && membersOpen && spreadAllowed);
}

/** Story: Grow circles that fit and keep crews together / A swap between two circles raises the lower of their lowest pair values (spec/groupFormation.md) @throws {never} */
//@ pure
export function circleSwapImproves(lowestFirst: number, lowestSecond: number, lowestFirstAfter: number, lowestSecondAfter: number): boolean {
  const local_1 = lowestFirst < lowestSecond ? lowestFirst : lowestSecond;
  const local_2 = lowestFirstAfter < lowestSecondAfter ? lowestFirstAfter : lowestSecondAfter;
  return local_2 > local_1 && exact_groupFormation(lowestFirstAfter + lowestSecondAfter) >= exact_groupFormation(lowestFirst + lowestSecond);
}

/** Story: Grow circles that fit and keep crews together / A swap between two circles raises the lower of their lowest pair values (spec/groupFormation.md) @throws {never} */
//@ pure
export function circleSwapRoundRuns(ranked: boolean, forcedCount: number): boolean {
  return !ranked && forcedCount <= 0;
}

/** Story: Grow circles that fit and keep crews together / A swap between two circles raises the lower of their lowest pair values (spec/groupFormation.md) @throws {never} */
//@ pure
export function lawForcedBuildKeepsGreedyCircles(ranked: boolean, forcedCount: number): boolean {
  //@ ensures \result === true
  return !(ranked || forcedCount > 0) || !circleSwapRoundRuns(ranked, forcedCount);
}

/** Story: Grow circles that fit and keep crews together / A swap between two circles raises the lower of their lowest pair values (spec/groupFormation.md) @throws {never} */
//@ pure
export function lawSwapLosesNoMoreThanItGains(lowestFirst: number, lowestSecond: number, lowestFirstAfter: number, lowestSecondAfter: number): boolean {
  //@ ensures \result === true
  const local_3 = lowestFirst < lowestSecond ? lowestFirst : lowestSecond;
  const local_4 = lowestFirst < lowestSecond ? lowestSecond : lowestFirst;
  const local_5 = lowestFirstAfter < lowestSecondAfter ? lowestFirstAfter : lowestSecondAfter;
  const local_6 = lowestFirstAfter < lowestSecondAfter ? lowestSecondAfter : lowestFirstAfter;
  const local_7 = circleSwapImproves(lowestFirst, lowestSecond, lowestFirstAfter, lowestSecondAfter);
  return !local_7 || exact_groupFormation(local_4 - local_6) <= exact_groupFormation(local_5 - local_3);
}

/** Story: Grow circles that fit and keep crews together / A swap between two circles raises the lower of their lowest pair values (spec/groupFormation.md) @throws {never} */
//@ pure
export function lawSwapLeavesNoCircleAtTheOldLow(lowestFirst: number, lowestSecond: number, lowestFirstAfter: number, lowestSecondAfter: number): boolean {
  //@ ensures \result === true
  return !circleSwapImproves(lowestFirst, lowestSecond, lowestFirstAfter, lowestSecondAfter) || ((lowestFirstAfter > lowestFirst || lowestFirstAfter > lowestSecond) && (lowestSecondAfter > lowestFirst || lowestSecondAfter > lowestSecond));
}

function adapter_field_groupFormation(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: Formation, event: Event): boolean {
  if (event.type === "startSearch") return canStartSearch(current, event.forcedEligible);
  if (event.type === "choosePrimary") return canChoosePrimary(current, event.members, event.meetsMinimum, event.hasHost, event.circle, event.circleLimits);
  if (event.type === "openAlternates") return canOpenAlternates(current, event.alternateLimit);
  if (event.type === "reserveAlternate") return canReserveAlternate(current, event.member, event.compatible, event.sameCityOverlap, event.pairedWithReserved);
  if (event.type === "finishGroup") return canFinishGroup(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: Formation, event: Event): Formation {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "startSearch") return canStartSearch(current, event.forcedEligible) ? startSearch(current, event.forcedEligible, event.hostRequired) : current;
  if (event.type === "choosePrimary") return canChoosePrimary(current, event.members, event.meetsMinimum, event.hasHost, event.circle, event.circleLimits) ? choosePrimary(current, event.members, event.meetsMinimum, event.hasHost, event.circle, event.circleLimits) : current;
  if (event.type === "openAlternates") return canOpenAlternates(current, event.alternateLimit) ? openAlternates(current, event.alternateLimit) : current;
  if (event.type === "reserveAlternate") return canReserveAlternate(current, event.member, event.compatible, event.sameCityOverlap, event.pairedWithReserved) ? reserveAlternate(current, event.member, event.compatible, event.sameCityOverlap, event.pairedWithReserved) : current;
  if (event.type === "finishGroup") return canFinishGroup(current) ? finishGroup(current) : current;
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
    const parse_CircleEvidence = (v: unknown): CircleEvidence | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const f0_r0 = Object.hasOwn(o0, "size") ? o0["size"] : undefined; const f0_v0 = typeof f0_r0 === "number" && Number.isSafeInteger(f0_r0) ? f0_r0 + 0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "lowestPairValue") ? o0["lowestPairValue"] : undefined; const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "pairValueTotal") ? o0["pairValueTotal"] : undefined; const f0_v2 = typeof f0_r2 === "number" && Number.isSafeInteger(f0_r2) ? f0_r2 + 0 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "pairCount") ? o0["pairCount"] : undefined; const f0_v3 = typeof f0_r3 === "number" && Number.isSafeInteger(f0_r3) ? f0_r3 + 0 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "standingLow") ? o0["standingLow"] : undefined; const f0_v4 = typeof f0_r4 === "number" && Number.isSafeInteger(f0_r4) ? f0_r4 + 0 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = Object.hasOwn(o0, "standingHigh") ? o0["standingHigh"] : undefined; const f0_v5 = typeof f0_r5 === "number" && Number.isSafeInteger(f0_r5) ? f0_r5 + 0 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = Object.hasOwn(o0, "uncertaintyTotal") ? o0["uncertaintyTotal"] : undefined; const f0_v6 = typeof f0_r6 === "number" && Number.isSafeInteger(f0_r6) ? f0_r6 + 0 : undefined; if (f0_v6 === undefined) return undefined; return { size: f0_v0, lowestPairValue: f0_v1, pairValueTotal: f0_v2, pairCount: f0_v3, standingLow: f0_v4, standingHigh: f0_v5, uncertaintyTotal: f0_v6 }; };
    const parse_CircleLimits = (v: unknown): CircleLimits | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const f0_r0 = Object.hasOwn(o0, "minimum") ? o0["minimum"] : undefined; const f0_v0 = typeof f0_r0 === "number" && Number.isSafeInteger(f0_r0) ? f0_r0 + 0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "maximum") ? o0["maximum"] : undefined; const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "pairFloor") ? o0["pairFloor"] : undefined; const f0_v2 = typeof f0_r2 === "number" && Number.isSafeInteger(f0_r2) ? f0_r2 + 0 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "parityBand") ? o0["parityBand"] : undefined; const f0_v3 = typeof f0_r3 === "number" && Number.isSafeInteger(f0_r3) ? f0_r3 + 0 : undefined; if (f0_v3 === undefined) return undefined; return { minimum: f0_v0, maximum: f0_v1, pairFloor: f0_v2, parityBand: f0_v3 }; };
    if (type === "startSearch") { const r0 = Object.hasOwn(raw, "forcedEligible") ? raw["forcedEligible"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "hostRequired") ? raw["hostRequired"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "startSearch", forcedEligible: p0, hostRequired: p1 }; }
    if (type === "choosePrimary") { const r0 = Object.hasOwn(raw, "members") ? raw["members"] : undefined; const p0 = ((v0: unknown): string[] | undefined => { if (!Array.isArray(v0)) return undefined; const out0: string[] = new Array(v0.length); for (let i0 = 0; i0 < v0.length; i0++) { if (!Object.hasOwn(v0, i0)) return undefined; const r0 = v0[i0]; const item0 = typeof r0 === "string" ? r0 : undefined; if (item0 === undefined) return undefined; out0[i0] = item0; } return out0; })(r0); if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "meetsMinimum") ? raw["meetsMinimum"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "hasHost") ? raw["hasHost"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "circle") ? raw["circle"] : undefined; const p3 = parse_CircleEvidence(r3); if (p3 === undefined) return undefined; const r4 = Object.hasOwn(raw, "circleLimits") ? raw["circleLimits"] : undefined; const p4 = parse_CircleLimits(r4); if (p4 === undefined) return undefined; return { type: "choosePrimary", members: p0, meetsMinimum: p1, hasHost: p2, circle: p3, circleLimits: p4 }; }
    if (type === "openAlternates") { const r0 = Object.hasOwn(raw, "alternateLimit") ? raw["alternateLimit"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; return { type: "openAlternates", alternateLimit: p0 }; }
    if (type === "reserveAlternate") { const r0 = Object.hasOwn(raw, "member") ? raw["member"] : undefined; const p0 = typeof r0 === "string" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "compatible") ? raw["compatible"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "sameCityOverlap") ? raw["sameCityOverlap"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "pairedWithReserved") ? raw["pairedWithReserved"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; return { type: "reserveAlternate", member: p0, compatible: p1, sameCityOverlap: p2, pairedWithReserved: p3 }; }
    if (type === "finishGroup") return { type: "finishGroup" };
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
export function parseState(x: unknown): Formation | undefined {
  try {
    const parse_CircleEvidence = (v: unknown): CircleEvidence | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 7) return undefined; const f0_r0 = adapter_field_groupFormation(o0, "size"); const f0_v0 = typeof f0_r0 === "number" && Number.isSafeInteger(f0_r0) ? f0_r0 + 0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_groupFormation(o0, "lowestPairValue"); const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_groupFormation(o0, "pairValueTotal"); const f0_v2 = typeof f0_r2 === "number" && Number.isSafeInteger(f0_r2) ? f0_r2 + 0 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_groupFormation(o0, "pairCount"); const f0_v3 = typeof f0_r3 === "number" && Number.isSafeInteger(f0_r3) ? f0_r3 + 0 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_groupFormation(o0, "standingLow"); const f0_v4 = typeof f0_r4 === "number" && Number.isSafeInteger(f0_r4) ? f0_r4 + 0 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_groupFormation(o0, "standingHigh"); const f0_v5 = typeof f0_r5 === "number" && Number.isSafeInteger(f0_r5) ? f0_r5 + 0 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = adapter_field_groupFormation(o0, "uncertaintyTotal"); const f0_v6 = typeof f0_r6 === "number" && Number.isSafeInteger(f0_r6) ? f0_r6 + 0 : undefined; if (f0_v6 === undefined) return undefined; return { size: f0_v0, lowestPairValue: f0_v1, pairValueTotal: f0_v2, pairCount: f0_v3, standingLow: f0_v4, standingHigh: f0_v5, uncertaintyTotal: f0_v6 }; };
    const parse_CircleLimits = (v: unknown): CircleLimits | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 4) return undefined; const f0_r0 = adapter_field_groupFormation(o0, "minimum"); const f0_v0 = typeof f0_r0 === "number" && Number.isSafeInteger(f0_r0) ? f0_r0 + 0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_groupFormation(o0, "maximum"); const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_groupFormation(o0, "pairFloor"); const f0_v2 = typeof f0_r2 === "number" && Number.isSafeInteger(f0_r2) ? f0_r2 + 0 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_groupFormation(o0, "parityBand"); const f0_v3 = typeof f0_r3 === "number" && Number.isSafeInteger(f0_r3) ? f0_r3 + 0 : undefined; if (f0_v3 === undefined) return undefined; return { minimum: f0_v0, maximum: f0_v1, pairFloor: f0_v2, parityBand: f0_v3 }; };
    const parse_Formation = (v: unknown): Formation | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 7) return undefined; const f0_r0 = adapter_field_groupFormation(o0, "phase"); const f0_v0 = (f0_r0 === "AwaitingPool" || f0_r0 === "Forming" || f0_r0 === "PrimaryChosen" || f0_r0 === "RankingAlternates" || f0_r0 === "Finished") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_groupFormation(o0, "hostRequired"); const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_groupFormation(o0, "primary"); const f0_v2 = ((v1: unknown): string[] | undefined => { if (!Array.isArray(v1)) return undefined; const out1: string[] = new Array(v1.length); for (let i1 = 0; i1 < v1.length; i1++) { const r1 = adapter_field_groupFormation(v1, i1); const item1 = typeof r1 === "string" ? r1 : undefined; if (item1 === undefined) return undefined; out1[i1] = item1; } return out1; })(f0_r2); if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_groupFormation(o0, "alternates"); const f0_v3 = ((v1: unknown): string[] | undefined => { if (!Array.isArray(v1)) return undefined; const out1: string[] = new Array(v1.length); for (let i1 = 0; i1 < v1.length; i1++) { const r1 = adapter_field_groupFormation(v1, i1); const item1 = typeof r1 === "string" ? r1 : undefined; if (item1 === undefined) return undefined; out1[i1] = item1; } return out1; })(f0_r3); if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_groupFormation(o0, "alternateLimit"); const f0_v4 = typeof f0_r4 === "number" && Number.isSafeInteger(f0_r4) ? f0_r4 + 0 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_groupFormation(o0, "circle"); const f0_v5 = parse_CircleEvidence(f0_r5); if (f0_v5 === undefined) return undefined; const f0_r6 = adapter_field_groupFormation(o0, "circleLimits"); const f0_v6 = parse_CircleLimits(f0_r6); if (f0_v6 === undefined) return undefined; return { phase: f0_v0, hostRequired: f0_v1, primary: f0_v2, alternates: f0_v3, alternateLimit: f0_v4, circle: f0_v5, circleLimits: f0_v6 }; };
    const parsed: Formation | undefined = parse_Formation(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): Formation {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_groupFormation(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}

/** Whole-number division as Quint does it: towards zero. */
//@ pure
export function quotient_groupFormation(a: number, b: number): number {
  //@ requires b !== 0
  if (b === 0) throw new RangeError("an integer cannot be divided by zero");
  return (a < 0 === b < 0 ? 1 : -1) * Math.floor(Math.abs(a) / Math.abs(b)) + 0;
}
