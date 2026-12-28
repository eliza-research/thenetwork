// GENERATED from spec/loveRadius.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Find a date within both travel limits / Both members' current dating limits apply until reveal (spec/loveRadius.md) */
export interface CurrentLovePair { adults: boolean; optedIn: boolean; safetyClear: boolean; complete: boolean; seeksMutually: boolean; agesFit: boolean; dealbreakersClear: boolean; radiusFits: boolean }

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/loveRadius.md","transitions":{},"guards":{},"schemas":{"CurrentLovePair":"Story: Find a date within both travel limits / Both members' current dating limits apply until reveal"}};

/** Story: Find a date within both travel limits / Date planning uses the matched members' canonical profiles (spec/loveRadius.md) */
export const maxMemberAliasHops: number = 8;

/** Story: Find a date within both travel limits / A meeting market must be available to both members (spec/loveRadius.md) @throws {never} */
//@ pure
export function sharedLoveMarket(inFirst: boolean, inSecond: boolean, listed: boolean): boolean {
  return inFirst && inSecond && listed;
}

/** Story: Find a date within both travel limits / The distance and margin must fit both members' limits (spec/loveRadius.md) @throws {never} */
//@ pure
export function withinAdjustedRadius(adjustedMiles: number, firstLimit: number, secondLimit: number): boolean {
  return adjustedMiles <= firstLimit && adjustedMiles <= secondLimit;
}

/** Story: Find a date within both travel limits / The distance and margin must fit both members' limits (spec/loveRadius.md) @throws {never} */
//@ pure
export function lawRadiusMutual(adjustedMiles: number, firstLimit: number, secondLimit: number): boolean {
  //@ ensures \result === true
  return !withinAdjustedRadius(adjustedMiles, firstLimit, secondLimit) || (adjustedMiles <= firstLimit && adjustedMiles <= secondLimit);
}

/** Story: Find a date within both travel limits / The distance and margin must fit both members' limits (spec/loveRadius.md) @throws {never} */
//@ pure
export function lawPairDecisionSymmetric(adjustedMiles: number, firstLimit: number, secondLimit: number): boolean {
  //@ ensures \result === true
  return withinAdjustedRadius(adjustedMiles, firstLimit, secondLimit) === withinAdjustedRadius(adjustedMiles, secondLimit, firstLimit);
}

/** Story: Find a date within both travel limits / Both members' current dating limits apply until reveal (spec/loveRadius.md) @throws {never} */
//@ pure
export function lovePairConstraintsCurrent(pair: CurrentLovePair): boolean {
  return pair.adults && pair.optedIn && pair.safetyClear && pair.complete && pair.seeksMutually && pair.agesFit && pair.dealbreakersClear && pair.radiusFits;
}

/** Story: Find a date within both travel limits / Both members' current dating limits apply until reveal (spec/loveRadius.md) @throws {never} */
//@ pure
export function lovePairContactAllowed(approved: boolean, pairCurrent: boolean, reveal: boolean, bothConsented: boolean): boolean {
  return approved && pairCurrent && (!reveal || bothConsented);
}

/** Story: Find a date within both travel limits / Both members' current dating limits apply until reveal (spec/loveRadius.md) @throws {never} */
//@ pure
export function lawLovePairRevealNeedsCurrentConsent(approved: boolean, pairCurrent: boolean, bothConsented: boolean): boolean {
  //@ ensures \result === true
  return !lovePairContactAllowed(approved, pairCurrent, true, bothConsented) || (approved && pairCurrent && bothConsented);
}

/** Story: Find a date within both travel limits / Date planning uses the matched members' canonical profiles (spec/loveRadius.md) @throws {never} */
//@ pure
export function mayFollowMemberAlias(currentMember: boolean, aliasExists: boolean, hops: number): boolean {
  return !currentMember && aliasExists && hops < maxMemberAliasHops;
}

/** Story: Find a date within both travel limits / Date planning uses the matched members' canonical profiles (spec/loveRadius.md) @throws {never} */
//@ pure
export function lawCurrentMemberIdHasPriority(aliasExists: boolean, hops: number): boolean {
  //@ ensures \result === true
  return !mayFollowMemberAlias(true, aliasExists, hops);
}

/** Story: Find a date within both travel limits / Date planning uses the matched members' canonical profiles (spec/loveRadius.md) @throws {never} */
//@ pure
export function lawMemberAliasSearchIsBounded(currentMember: boolean, aliasExists: boolean, hops: number): boolean {
  //@ ensures \result === true
  return !(hops >= maxMemberAliasHops) || !mayFollowMemberAlias(currentMember, aliasExists, hops);
}

/** Story: Find a date within both travel limits / A mutual named introduction stays in first-date history (spec/loveRadius.md) @throws {never} */
//@ pure
export function loveFirstIntroductionAt(firstCollected: number, firstReceived: number, secondCollected: number, secondReceived: number, asOf: number): number {
  return firstCollected >= 0 && secondCollected >= 0 && firstReceived >= firstCollected && secondReceived >= secondCollected && firstReceived <= asOf && secondReceived <= asOf ? (firstReceived >= secondReceived ? firstReceived : secondReceived) : -1;
}

/** Story: Find a date within both travel limits / A mutual named introduction stays in first-date history (spec/loveRadius.md) @throws {never} */
//@ pure
export function lawLoveIntroductionNeedsBothReceipts(firstCollected: number, firstReceived: number, secondCollected: number, asOf: number): boolean {
  //@ ensures \result === true
  return loveFirstIntroductionAt(firstCollected, firstReceived, secondCollected, -1, asOf) === -1;
}

/** Story: Find a date within both travel limits / Only encounter-backed blocks inform a member review (spec/loveRadius.md) @throws {never} */
//@ pure
export function loveRecordedBlockContext(encounterResult: string): boolean {
  return (["completed", "no_show"] as string[]).includes(encounterResult);
}

/** Story: Find a date within both travel limits / Only encounter-backed blocks inform a member review (spec/loveRadius.md) @throws {never} */
//@ pure
export function loveContextualBlockAllowed(encounterAt: number, blockedAt: number, now: number): boolean {
  return encounterAt >= 0 && encounterAt <= blockedAt && blockedAt <= now;
}

/** Story: Find a date within both travel limits / Only encounter-backed blocks inform a member review (spec/loveRadius.md) @throws {never} */
//@ pure
export function lawNoBlockContextWithoutAnEncounter(blockedAt: number, now: number): boolean {
  //@ ensures \result === true
  return !loveContextualBlockAllowed(-1, blockedAt, now);
}
