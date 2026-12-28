// GENERATED from spec/candidateSearch.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type UtilityTerm as pairValue_UtilityTerm, type PairSide as pairValue_PairSide, type PairRules as pairValue_PairRules, pairValueScale as pairValue_pairValueScale, boundedValue as pairValue_boundedValue, coverageValue as pairValue_coverageValue, closenessValue as pairValue_closenessValue, utilityTermWeight as pairValue_utilityTermWeight, directedUtility as pairValue_directedUtility, lawUtilityTermsBounded as pairValue_lawUtilityTermsBounded, lawDirectedUtilityBounded as pairValue_lawDirectedUtilityBounded, harmonicValue as pairValue_harmonicValue, lawHarmonicBetweenSides as pairValue_lawHarmonicBetweenSides, lawHarmonicMonotone as pairValue_lawHarmonicMonotone, noPairValue as pairValue_noPairValue, pairAdmissible as pairValue_pairAdmissible, pairValue as pairValue_pairValue, lawNoOneSidedPair as pairValue_lawNoOneSidedPair, lawPairValueSymmetric as pairValue_lawPairValueSymmetric, lawPairValueBounded as pairValue_lawPairValueBounded, standingGap as pairValue_standingGap, parityAllowed as pairValue_parityAllowed, lawParityHolds as pairValue_lawParityHolds, parityPenalty as pairValue_parityPenalty, lawSmallerGapNeverWorse as pairValue_lawSmallerGapNeverWorse, exchangeBalanced as pairValue_exchangeBalanced, lawBalancedExchange as pairValue_lawBalancedExchange } from "./pairValue.ts";

/** Story: Keep the best candidates within a fixed number of pair checks / A search starts once with a positive limit and a budget no smaller than the limit (spec/candidateSearch.md) */
export type SearchPhase = "Idle" | "Scanning" | "Exact" | "Budgeted";
/** Story: Keep the best candidates within a fixed number of pair checks / A search starts once with a positive limit and a budget no smaller than the limit (spec/candidateSearch.md) */
export interface RankedCandidate { value: number; ordinal: number }
/** Story: Keep the best candidates within a fixed number of pair checks / A search starts once with a positive limit and a budget no smaller than the limit (spec/candidateSearch.md) */
export interface CandidateSearch { phase: SearchPhase; limit: number; budget: number; checks: number; kept: RankedCandidate[]; bestDropped: number; bestDroppedOrdinal: number; unseenBound: number }
/** Story: Keep the best candidates within a fixed number of pair checks / Each check counts once and keeps the candidate only when it ranks among the best (spec/candidateSearch.md) */
export interface WorstKeptScan { position: number; worstPosition: number; worst: RankedCandidate }

/** One variant per transition in the spec. */
export type Event =
  | { type: "beginSearch"; limit: number; budget: number }
  | { type: "checkCandidate"; value: number; ordinal: number }
  | { type: "closeExact"; unseenBound: number }
  | { type: "closeBudgeted"; unseenBound: number; walkSpent: boolean; touchedBound: number };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/candidateSearch.md","transitions":{"beginSearch":"Story: Keep the best candidates within a fixed number of pair checks / A search starts once with a positive limit and a budget no smaller than the limit","checkCandidate":"Story: Keep the best candidates within a fixed number of pair checks / Each check counts once and keeps the candidate only when it ranks among the best","closeExact":"Story: Keep the best candidates within a fixed number of pair checks / An exact search stops only when no unseen candidate can enter the kept list","closeBudgeted":"Story: Keep the best candidates within a fixed number of pair checks / A search that spends its budget or its posting walk before it is exact reports the value it may have missed"},"guards":{"beginSearch":"Story: Keep the best candidates within a fixed number of pair checks / A search starts once with a positive limit and a budget no smaller than the limit","checkCandidate":"Story: Keep the best candidates within a fixed number of pair checks / Each check counts once and keeps the candidate only when it ranks among the best","closeExact":"Story: Keep the best candidates within a fixed number of pair checks / An exact search stops only when no unseen candidate can enter the kept list","closeBudgeted":"Story: Keep the best candidates within a fixed number of pair checks / A search that spends its budget or its posting walk before it is exact reports the value it may have missed"},"schemas":{"SearchPhase":"Story: Keep the best candidates within a fixed number of pair checks / A search starts once with a positive limit and a budget no smaller than the limit","RankedCandidate":"Story: Keep the best candidates within a fixed number of pair checks / A search starts once with a positive limit and a budget no smaller than the limit","CandidateSearch":"Story: Keep the best candidates within a fixed number of pair checks / A search starts once with a positive limit and a budget no smaller than the limit","WorstKeptScan":"Story: Keep the best candidates within a fixed number of pair checks / Each check counts once and keeps the candidate only when it ranks among the best"}};

/** Story: Search only where a pair can have a value / The posting walk covers or bounds every partner in the window (spec/candidateSearch.md) */
export const searchTouchesPerCheck: number = 8;
/** Story: Keep the best candidates within a fixed number of pair checks / A search starts once with a positive limit and a budget no smaller than the limit (spec/candidateSearch.md) */
export const initial: CandidateSearch = { phase: "Idle", limit: 0, budget: 0, checks: 0, kept: ([] as RankedCandidate[]), bestDropped: pairValue_noPairValue, bestDroppedOrdinal: 0, unseenBound: pairValue_noPairValue };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: CandidateSearch): boolean {
  return alwaysIdleSearchIsEmpty(current) && alwaysChecksWithinBudget(current) && alwaysKeptWithinLimit(current) && alwaysKeptValuesAreRealPairs(current) && alwaysDroppedOnlyWhenFull(current) && alwaysKeptOrdinalsDistinct(current) && alwaysKeptBeatDropped(current) && alwaysKeptRankAboveDropped(current) && alwaysExactBeatsUnseen(current);
}

/** Story: Search only where a pair can have a value / The standing window contains every partner that the parity rule allows (spec/candidateSearch.md) @throws {never} */
//@ pure
export function searchWindowLow(standing: number, offset: number, band: number, uncertainty: number, uncertaintyCeiling: number): number {
  return exact_candidateSearch(exact_candidateSearch(standing - offset) - exact_candidateSearch(exact_candidateSearch(band + uncertainty) + uncertaintyCeiling));
}

/** Story: Search only where a pair can have a value / The standing window contains every partner that the parity rule allows (spec/candidateSearch.md) @throws {never} */
//@ pure
export function searchWindowHigh(standing: number, offset: number, band: number, uncertainty: number, uncertaintyCeiling: number): number {
  return exact_candidateSearch(exact_candidateSearch(standing - offset) + exact_candidateSearch(exact_candidateSearch(band + uncertainty) + uncertaintyCeiling));
}

/** Story: Search only where a pair can have a value / The standing window contains every partner that the parity rule allows (spec/candidateSearch.md) @throws {never} */
//@ pure
export function inSearchWindow(otherStanding: number, standing: number, offset: number, band: number, uncertainty: number, uncertaintyCeiling: number): boolean {
  return searchWindowLow(standing, offset, band, uncertainty, uncertaintyCeiling) <= otherStanding && otherStanding <= searchWindowHigh(standing, offset, band, uncertainty, uncertaintyCeiling);
}

/** Story: Search only where a pair can have a value / The standing window contains every partner that the parity rule allows (spec/candidateSearch.md) @throws {never} */
//@ pure
export function lawWindowComplete(standing: number, otherStanding: number, offset: number, band: number, uncertainty: number, otherUncertainty: number, uncertaintyCeiling: number): boolean {
  //@ ensures \result === true
  return !(otherUncertainty <= uncertaintyCeiling && pairValue_parityAllowed(pairValue_standingGap(standing, otherStanding, offset), band, uncertainty, otherUncertainty)) || inSearchWindow(otherStanding, standing, offset, band, uncertainty, uncertaintyCeiling);
}

/** Story: Search only where a pair can have a value / Segment blocking never drops a pair the pair gate admits (spec/candidateSearch.md) @throws {never} */
//@ pure
export function segmentPairAllowed(reachesOther: boolean, otherReaches: boolean): boolean {
  return reachesOther && otherReaches;
}

/** Story: Search only where a pair can have a value / Segment blocking never drops a pair the pair gate admits (spec/candidateSearch.md) @throws {never} */
//@ pure
export function lawSegmentBlockingComplete(reachesOther: boolean, otherReaches: boolean): boolean {
  //@ ensures \result === true
  return !segmentPairAllowed(reachesOther, otherReaches) || reachesOther;
}

/** Story: Search only where a pair can have a value / Mutual acceptance masks never drop a pair the pack rules admit (spec/candidateSearch.md) @throws {never} */
//@ pure
export function maskPairAllowed(acceptsOther: boolean, otherAccepts: boolean): boolean {
  return acceptsOther && otherAccepts;
}

/** Story: Search only where a pair can have a value / A bound is never below the value of the pair it covers (spec/candidateSearch.md) @throws {never} */
//@ pure
export function bucketValueBound(utilityBound: number, otherUtilityBound: number, leastPenalty: number): number {
  const local_0 = exact_candidateSearch(pairValue_harmonicValue(utilityBound, otherUtilityBound) - leastPenalty);
  return local_0 > 0 ? local_0 : 0;
}

/** Story: Search only where a pair can have a value / A bound is never below the value of the pair it covers (spec/candidateSearch.md) @throws {never} */
//@ pure
export function lawBucketBoundSound(utility: number, otherUtility: number, penalty: number, utilityBound: number, otherUtilityBound: number, leastPenalty: number): boolean {
  //@ ensures \result === true
  const local_1 = exact_candidateSearch(pairValue_harmonicValue(utility, otherUtility) - penalty);
  const local_2 = local_1 > 0 ? local_1 : 0;
  return !(utility <= utilityBound && otherUtility <= otherUtilityBound && penalty >= leastPenalty && leastPenalty >= 0) || local_2 <= bucketValueBound(utilityBound, otherUtilityBound, leastPenalty);
}

/** Story: Search only where a pair can have a value / A bound is never below the value of the pair it covers (spec/candidateSearch.md) @throws {never} */
//@ pure
export function unseenValueBound(utilityBound: number, otherUtilityBound: number, exchangeBound: number, otherExchangeBound: number, rules: pairValue_PairRules): number {
  const local_3 = utilityBound < rules.utilityFloor || otherUtilityBound < rules.utilityFloor;
  const local_4 = rules.balanceRequired && (exchangeBound < rules.exchangeFloor || otherExchangeBound < rules.exchangeFloor);
  return local_3 || local_4 ? pairValue_noPairValue : bucketValueBound(utilityBound, otherUtilityBound, 0);
}

/** Story: Search only where a pair can have a value / A bound is never below the value of the pair it covers (spec/candidateSearch.md) @throws {never} */
//@ pure
export function lawCandidateBoundSound(side: pairValue_PairSide, other: pairValue_PairSide, offset: number, rules: pairValue_PairRules, utilityBound: number, otherUtilityBound: number): boolean {
  //@ ensures \result === true
  return !(side.utility <= utilityBound && other.utility <= otherUtilityBound) || pairValue_pairValue(side, other, offset, rules) <= pairValue_pairValue(({ ...side, utility: utilityBound } as pairValue_PairSide), ({ ...other, utility: otherUtilityBound } as pairValue_PairSide), offset, rules);
}

/** Story: Search only where a pair can have a value / A bound is never below the value of the pair it covers (spec/candidateSearch.md) @throws {never} */
//@ pure
export function lawPackBoundSound(weight: number, packValue: number, packBound: number): boolean {
  //@ ensures \result === true
  return !(packValue <= packBound) || exact_candidateSearch(pairValue_utilityTermWeight(({ weight: weight, value: packValue } as pairValue_UtilityTerm)) * pairValue_boundedValue(packValue)) <= exact_candidateSearch(pairValue_utilityTermWeight(({ weight: weight, value: packBound } as pairValue_UtilityTerm)) * pairValue_boundedValue(packBound));
}

/** Story: Search only where a pair can have a value / A bound is never below the value of the pair it covers (spec/candidateSearch.md) @throws {never} */
//@ pure
export function lawUnseenBoundSound(side: pairValue_PairSide, other: pairValue_PairSide, offset: number, rules: pairValue_PairRules, utilityBound: number, otherUtilityBound: number, exchangeBound: number, otherExchangeBound: number): boolean {
  //@ ensures \result === true
  return !(side.utility <= utilityBound && other.utility <= otherUtilityBound && side.exchange <= exchangeBound && other.exchange <= otherExchangeBound) || pairValue_pairValue(side, other, offset, rules) <= unseenValueBound(utilityBound, otherUtilityBound, exchangeBound, otherExchangeBound, rules);
}

/** Story: Search only where a pair can have a value / The posting walk covers or bounds every partner in the window (spec/candidateSearch.md) @throws {never} */
//@ pure
export function searchMayTouch(touches: number, budget: number): boolean {
  return touches < exact_candidateSearch(searchTouchesPerCheck * budget);
}

/** Story: Search only where a pair can have a value / The posting walk covers or bounds every partner in the window (spec/candidateSearch.md) @throws {never} */
//@ pure
export function lawSearchTouchesStayWithinLimit(touches: number, budget: number): boolean {
  //@ ensures \result === true
  return !searchMayTouch(touches, budget) || exact_candidateSearch(touches + 1) <= exact_candidateSearch(searchTouchesPerCheck * budget);
}

/** Story: Search only where a pair can have a value / A pack class cap bounds the pack term of every partner the walk did not touch (spec/candidateSearch.md) @throws {never} */
//@ pure
export function searchUntouchedSharesNoTag(openAffinity: number, openComplement: number, openReturned: number): boolean {
  return openAffinity === 0 && openComplement === 0 && openReturned === 0;
}

/** Story: Search only where a pair can have a value / A pack class cap bounds the pack term of every partner the walk did not touch (spec/candidateSearch.md) @throws {never} */
//@ pure
export function lawUntouchedSharesNoTag(openAffinity: number, openComplement: number, openReturned: number, affinityHits: number, complementHits: number, returnedHits: number): boolean {
  //@ ensures \result === true
  return !(0 <= affinityHits && affinityHits <= openAffinity && 0 <= complementHits && complementHits <= openComplement && 0 <= returnedHits && returnedHits <= openReturned && searchUntouchedSharesNoTag(openAffinity, openComplement, openReturned)) || (affinityHits === 0 && complementHits === 0 && returnedHits === 0);
}

/** Story: Keep the best candidates within a fixed number of pair checks / A search starts once with a positive limit and a budget no smaller than the limit (spec/candidateSearch.md) @throws {never} */
//@ pure
export function canBeginSearch(s: CandidateSearch, limit: number, budget: number): boolean {
  return s.phase === "Idle" && limit > 0 && budget >= limit;
}

/** Story: Keep the best candidates within a fixed number of pair checks / A search starts once with a positive limit and a budget no smaller than the limit (spec/candidateSearch.md) @throws {never} */
//@ pure
export function beginSearch(s: CandidateSearch, limit: number, budget: number): CandidateSearch {
  //@ ensures (inv(s) && canBeginSearch(s, limit, budget)) ==> alwaysIdleSearchIsEmpty(\result)
  //@ ensures (inv(s) && canBeginSearch(s, limit, budget)) ==> alwaysChecksWithinBudget(\result)
  //@ ensures (inv(s) && canBeginSearch(s, limit, budget)) ==> alwaysKeptWithinLimit(\result)
  //@ ensures (inv(s) && canBeginSearch(s, limit, budget)) ==> alwaysKeptValuesAreRealPairs(\result)
  //@ ensures (inv(s) && canBeginSearch(s, limit, budget)) ==> alwaysDroppedOnlyWhenFull(\result)
  //@ ensures (inv(s) && canBeginSearch(s, limit, budget)) ==> alwaysKeptOrdinalsDistinct(\result)
  //@ ensures (inv(s) && canBeginSearch(s, limit, budget)) ==> alwaysKeptBeatDropped(\result)
  //@ ensures (inv(s) && canBeginSearch(s, limit, budget)) ==> alwaysKeptRankAboveDropped(\result)
  //@ ensures (inv(s) && canBeginSearch(s, limit, budget)) ==> alwaysExactBeatsUnseen(\result)
  //@ ensures (inv(s) && canBeginSearch(s, limit, budget)) ==> stepEachCheckCountsOnce(s, "beginSearch", \result)
  //@ ensures (inv(s) && canBeginSearch(s, limit, budget)) ==> stepClosedSearchStaysClosed(s, \result)
  return { ...s, phase: "Scanning", limit: limit, budget: budget };
}

/** Story: Keep the best candidates within a fixed number of pair checks / A search starts once with a positive limit and a budget no smaller than the limit (spec/candidateSearch.md) @throws {never} */
//@ pure
export function alwaysIdleSearchIsEmpty(s: CandidateSearch): boolean {
  return !(s.phase === "Idle") || (s.checks === 0 && s.kept.length === 0 && s.bestDropped === pairValue_noPairValue);
}

/** Story: Keep the best candidates within a fixed number of pair checks / A search starts once with a positive limit and a budget no smaller than the limit (spec/candidateSearch.md) @throws {never} */
//@ pure
export function alwaysChecksWithinBudget(s: CandidateSearch): boolean {
  return s.checks <= s.budget;
}

/** Story: Keep the best candidates within a fixed number of pair checks / Each check counts once and keeps the candidate only when it ranks among the best (spec/candidateSearch.md) @throws {never} */
//@ pure
export function candidateRanksAbove(candidate: RankedCandidate, other: RankedCandidate): boolean {
  return candidate.value > other.value || (candidate.value === other.value && candidate.ordinal < other.ordinal);
}

/** Story: Keep the best candidates within a fixed number of pair checks / Each check counts once and keeps the candidate only when it ranks among the best (spec/candidateSearch.md) @throws {never} */
//@ pure
export function searchHigherRanked(left: RankedCandidate, right: RankedCandidate): RankedCandidate {
  return candidateRanksAbove(right, left) ? right : left;
}

/** Story: Keep the best candidates within a fixed number of pair checks / Each check counts once and keeps the candidate only when it ranks among the best (spec/candidateSearch.md) @throws {never} */
//@ pure
export function searchDroppedRank(s: CandidateSearch): RankedCandidate {
  return { value: s.bestDropped, ordinal: s.bestDroppedOrdinal };
}

/** Story: Keep the best candidates within a fixed number of pair checks / Each check counts once and keeps the candidate only when it ranks among the best (spec/candidateSearch.md) @throws {never} */
//@ pure
export function worstKeptScan(kept: RankedCandidate[]): WorstKeptScan {
  return kept.reduce((scan: WorstKeptScan, candidate: RankedCandidate) => scan.worstPosition < 0 || candidateRanksAbove(scan.worst, candidate) ? ({ position: exact_candidateSearch(scan.position + 1), worstPosition: scan.position, worst: candidate } as WorstKeptScan) : ({ ...scan, position: exact_candidateSearch(scan.position + 1) } as WorstKeptScan), ({ position: 0, worstPosition: -1, worst: ({ value: 0, ordinal: 0 } as RankedCandidate) } as WorstKeptScan));
}

/** Story: Keep the best candidates within a fixed number of pair checks / Each check counts once and keeps the candidate only when it ranks among the best (spec/candidateSearch.md) @throws {never} */
//@ pure
export function canCheckCandidate(s: CandidateSearch, ordinal: number): boolean {
  return s.phase === "Scanning" && s.checks < s.budget && !s.kept.some((c: RankedCandidate) => c.ordinal === ordinal);
}

/** Story: Keep the best candidates within a fixed number of pair checks / Each check counts once and keeps the candidate only when it ranks among the best (spec/candidateSearch.md) @throws {never} */
//@ pure
export function checkCandidate(s: CandidateSearch, value: number, ordinal: number): CandidateSearch {
  //@ ensures (inv(s) && canCheckCandidate(s, ordinal)) ==> alwaysIdleSearchIsEmpty(\result)
  //@ ensures (inv(s) && canCheckCandidate(s, ordinal)) ==> alwaysChecksWithinBudget(\result)
  //@ ensures (inv(s) && canCheckCandidate(s, ordinal)) ==> alwaysKeptWithinLimit(\result)
  //@ ensures (inv(s) && canCheckCandidate(s, ordinal)) ==> alwaysKeptValuesAreRealPairs(\result)
  //@ ensures (inv(s) && canCheckCandidate(s, ordinal)) ==> alwaysDroppedOnlyWhenFull(\result)
  //@ ensures (inv(s) && canCheckCandidate(s, ordinal)) ==> alwaysKeptOrdinalsDistinct(\result)
  //@ ensures (inv(s) && canCheckCandidate(s, ordinal)) ==> alwaysKeptBeatDropped(\result)
  //@ ensures (inv(s) && canCheckCandidate(s, ordinal)) ==> alwaysKeptRankAboveDropped(\result)
  //@ ensures (inv(s) && canCheckCandidate(s, ordinal)) ==> alwaysExactBeatsUnseen(\result)
  //@ ensures (inv(s) && canCheckCandidate(s, ordinal)) ==> stepEachCheckCountsOnce(s, "checkCandidate", \result)
  //@ ensures (inv(s) && canCheckCandidate(s, ordinal)) ==> stepClosedSearchStaysClosed(s, \result)
  const local_5: RankedCandidate = { value: value, ordinal: ordinal };
  const local_6: WorstKeptScan = worstKeptScan(s.kept);
  const local_7: RankedCandidate = searchHigherRanked(searchDroppedRank(s), local_6.worst);
  const local_8: RankedCandidate = searchHigherRanked(searchDroppedRank(s), local_5);
  const local_9: CandidateSearch = { ...s, checks: exact_candidateSearch(s.checks + 1) };
  return value < 0 ? local_9 : (s.kept.length < s.limit ? ({ ...local_9, kept: s.kept.concat([local_5]) } as CandidateSearch) : (local_6.worstPosition >= 0 && local_6.worstPosition < s.kept.length && candidateRanksAbove(local_5, local_6.worst) ? ({ ...local_9, kept: removeAt0_candidateSearch(s.kept, local_6.worstPosition).concat([local_5]), bestDropped: local_7.value, bestDroppedOrdinal: local_7.ordinal } as CandidateSearch) : ({ ...local_9, bestDropped: local_8.value, bestDroppedOrdinal: local_8.ordinal } as CandidateSearch)));
}

/** Story: Keep the best candidates within a fixed number of pair checks / Each check counts once and keeps the candidate only when it ranks among the best (spec/candidateSearch.md) @throws {never} */
//@ pure
export function alwaysKeptWithinLimit(s: CandidateSearch): boolean {
  return s.kept.length <= s.limit;
}

/** Story: Keep the best candidates within a fixed number of pair checks / Each check counts once and keeps the candidate only when it ranks among the best (spec/candidateSearch.md) @throws {never} */
//@ pure
export function alwaysKeptValuesAreRealPairs(s: CandidateSearch): boolean {
  return !s.kept.some((c: RankedCandidate) => !(c.value >= 0));
}

/** Story: Keep the best candidates within a fixed number of pair checks / Each check counts once and keeps the candidate only when it ranks among the best (spec/candidateSearch.md) @throws {never} */
//@ pure
export function alwaysDroppedOnlyWhenFull(s: CandidateSearch): boolean {
  return !(s.bestDropped > pairValue_noPairValue) || s.kept.length === s.limit;
}

/** Story: Keep the best candidates within a fixed number of pair checks / Each check counts once and keeps the candidate only when it ranks among the best (spec/candidateSearch.md) @throws {never} */
//@ pure
export function alwaysKeptOrdinalsDistinct(s: CandidateSearch): boolean {
  return !s.kept.some((c: RankedCandidate) => !(s.kept.filter((d: RankedCandidate) => d.ordinal === c.ordinal).length === 1));
}

/** Story: Keep the best candidates within a fixed number of pair checks / Each check counts once and keeps the candidate only when it ranks among the best (spec/candidateSearch.md) @throws {never} */
//@ pure
export function alwaysKeptBeatDropped(s: CandidateSearch): boolean {
  return !s.kept.some((c: RankedCandidate) => !(c.value >= s.bestDropped));
}

/** Story: Keep the best candidates within a fixed number of pair checks / Each check counts once and keeps the candidate only when it ranks among the best (spec/candidateSearch.md) @throws {never} */
//@ pure
export function alwaysKeptRankAboveDropped(s: CandidateSearch): boolean {
  const local_10: RankedCandidate = searchDroppedRank(s);
  return !(s.bestDropped > pairValue_noPairValue) || !s.kept.some((c: RankedCandidate) => !candidateRanksAbove(c, local_10));
}

/** Story: Keep the best candidates within a fixed number of pair checks / Each check counts once and keeps the candidate only when it ranks among the best (spec/candidateSearch.md) @throws {never} */
//@ pure
export function stepEachCheckCountsOnce(before: CandidateSearch, via: string, after: CandidateSearch): boolean {
  return via === "checkCandidate" ? after.checks === exact_candidateSearch(before.checks + 1) : after.checks === before.checks;
}

/** Story: Keep the best candidates within a fixed number of pair checks / Each check counts once and keeps the candidate only when it ranks among the best (spec/candidateSearch.md) @throws {never} */
//@ pure
export function sometimesDroppedCandidate(s: CandidateSearch): boolean {
  return s.bestDropped >= 0;
}

/** Story: Keep the best candidates within a fixed number of pair checks / An exact search stops only when no unseen candidate can enter the kept list (spec/candidateSearch.md) @throws {never} */
//@ pure
export function searchStopsExact(s: CandidateSearch, unseenBound: number): boolean {
  return unseenBound < 0 || (s.kept.length === s.limit && !s.kept.some((c: RankedCandidate) => !(c.value > unseenBound)));
}

/** Story: Keep the best candidates within a fixed number of pair checks / An exact search stops only when no unseen candidate can enter the kept list (spec/candidateSearch.md) @throws {never} */
//@ pure
export function canCloseExact(s: CandidateSearch, unseenBound: number): boolean {
  return s.phase === "Scanning" && searchStopsExact(s, unseenBound);
}

/** Story: Keep the best candidates within a fixed number of pair checks / An exact search stops only when no unseen candidate can enter the kept list (spec/candidateSearch.md) @throws {never} */
//@ pure
export function closeExact(s: CandidateSearch, unseenBound: number): CandidateSearch {
  //@ ensures (inv(s) && canCloseExact(s, unseenBound)) ==> alwaysIdleSearchIsEmpty(\result)
  //@ ensures (inv(s) && canCloseExact(s, unseenBound)) ==> alwaysChecksWithinBudget(\result)
  //@ ensures (inv(s) && canCloseExact(s, unseenBound)) ==> alwaysKeptWithinLimit(\result)
  //@ ensures (inv(s) && canCloseExact(s, unseenBound)) ==> alwaysKeptValuesAreRealPairs(\result)
  //@ ensures (inv(s) && canCloseExact(s, unseenBound)) ==> alwaysDroppedOnlyWhenFull(\result)
  //@ ensures (inv(s) && canCloseExact(s, unseenBound)) ==> alwaysKeptOrdinalsDistinct(\result)
  //@ ensures (inv(s) && canCloseExact(s, unseenBound)) ==> alwaysKeptBeatDropped(\result)
  //@ ensures (inv(s) && canCloseExact(s, unseenBound)) ==> alwaysKeptRankAboveDropped(\result)
  //@ ensures (inv(s) && canCloseExact(s, unseenBound)) ==> alwaysExactBeatsUnseen(\result)
  //@ ensures (inv(s) && canCloseExact(s, unseenBound)) ==> stepEachCheckCountsOnce(s, "closeExact", \result)
  //@ ensures (inv(s) && canCloseExact(s, unseenBound)) ==> stepClosedSearchStaysClosed(s, \result)
  return { ...s, phase: "Exact", unseenBound: unseenBound };
}

/** Story: Keep the best candidates within a fixed number of pair checks / An exact search stops only when no unseen candidate can enter the kept list (spec/candidateSearch.md) @throws {never} */
//@ pure
export function alwaysExactBeatsUnseen(s: CandidateSearch): boolean {
  return !(s.phase === "Exact") || searchStopsExact(s, s.unseenBound);
}

/** Story: Keep the best candidates within a fixed number of pair checks / An exact search stops only when no unseen candidate can enter the kept list (spec/candidateSearch.md) @throws {never} */
//@ pure
export function sometimesExact(s: CandidateSearch): boolean {
  return s.phase === "Exact" && s.unseenBound >= 0;
}

/** Story: Keep the best candidates within a fixed number of pair checks / A search that spends its budget or its posting walk before it is exact reports the value it may have missed (spec/candidateSearch.md) @throws {never} */
//@ pure
export function canCloseBudgeted(s: CandidateSearch, unseenBound: number, walkSpent: boolean, touchedBound: number): boolean {
  return s.phase === "Scanning" && (s.checks >= s.budget || (walkSpent && searchStopsExact(s, touchedBound))) && !searchStopsExact(s, unseenBound);
}

/** Story: Keep the best candidates within a fixed number of pair checks / A search that spends its budget or its posting walk before it is exact reports the value it may have missed (spec/candidateSearch.md) @throws {never} */
//@ pure
export function closeBudgeted(s: CandidateSearch, unseenBound: number, walkSpent: boolean, touchedBound: number): CandidateSearch {
  //@ ensures (inv(s) && canCloseBudgeted(s, unseenBound, walkSpent, touchedBound)) ==> alwaysIdleSearchIsEmpty(\result)
  //@ ensures (inv(s) && canCloseBudgeted(s, unseenBound, walkSpent, touchedBound)) ==> alwaysChecksWithinBudget(\result)
  //@ ensures (inv(s) && canCloseBudgeted(s, unseenBound, walkSpent, touchedBound)) ==> alwaysKeptWithinLimit(\result)
  //@ ensures (inv(s) && canCloseBudgeted(s, unseenBound, walkSpent, touchedBound)) ==> alwaysKeptValuesAreRealPairs(\result)
  //@ ensures (inv(s) && canCloseBudgeted(s, unseenBound, walkSpent, touchedBound)) ==> alwaysDroppedOnlyWhenFull(\result)
  //@ ensures (inv(s) && canCloseBudgeted(s, unseenBound, walkSpent, touchedBound)) ==> alwaysKeptOrdinalsDistinct(\result)
  //@ ensures (inv(s) && canCloseBudgeted(s, unseenBound, walkSpent, touchedBound)) ==> alwaysKeptBeatDropped(\result)
  //@ ensures (inv(s) && canCloseBudgeted(s, unseenBound, walkSpent, touchedBound)) ==> alwaysKeptRankAboveDropped(\result)
  //@ ensures (inv(s) && canCloseBudgeted(s, unseenBound, walkSpent, touchedBound)) ==> alwaysExactBeatsUnseen(\result)
  //@ ensures (inv(s) && canCloseBudgeted(s, unseenBound, walkSpent, touchedBound)) ==> stepEachCheckCountsOnce(s, "closeBudgeted", \result)
  //@ ensures (inv(s) && canCloseBudgeted(s, unseenBound, walkSpent, touchedBound)) ==> stepClosedSearchStaysClosed(s, \result)
  return { ...s, phase: "Budgeted", unseenBound: unseenBound };
}

/** Story: Keep the best candidates within a fixed number of pair checks / A search that spends its budget or its posting walk before it is exact reports the value it may have missed (spec/candidateSearch.md) @throws {never} */
//@ pure
export function stepClosedSearchStaysClosed(before: CandidateSearch, after: CandidateSearch): boolean {
  return !(before.phase === "Exact" || before.phase === "Budgeted") || equal_candidateSearch(after, before);
}

/** Story: Keep the best candidates within a fixed number of pair checks / A search that spends its budget or its posting walk before it is exact reports the value it may have missed (spec/candidateSearch.md) @throws {never} */
//@ pure
export function sometimesBudgeted(s: CandidateSearch): boolean {
  return s.phase === "Budgeted";
}

function adapter_field_candidateSearch(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: CandidateSearch, event: Event): boolean {
  if (event.type === "beginSearch") return canBeginSearch(current, event.limit, event.budget);
  if (event.type === "checkCandidate") return canCheckCandidate(current, event.ordinal);
  if (event.type === "closeExact") return canCloseExact(current, event.unseenBound);
  if (event.type === "closeBudgeted") return canCloseBudgeted(current, event.unseenBound, event.walkSpent, event.touchedBound);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: CandidateSearch, event: Event): CandidateSearch {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "beginSearch") return canBeginSearch(current, event.limit, event.budget) ? beginSearch(current, event.limit, event.budget) : current;
  if (event.type === "checkCandidate") return canCheckCandidate(current, event.ordinal) ? checkCandidate(current, event.value, event.ordinal) : current;
  if (event.type === "closeExact") return canCloseExact(current, event.unseenBound) ? closeExact(current, event.unseenBound) : current;
  if (event.type === "closeBudgeted") return canCloseBudgeted(current, event.unseenBound, event.walkSpent, event.touchedBound) ? closeBudgeted(current, event.unseenBound, event.walkSpent, event.touchedBound) : current;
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
    if (type === "beginSearch") { const r0 = Object.hasOwn(raw, "limit") ? raw["limit"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "budget") ? raw["budget"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; return { type: "beginSearch", limit: p0, budget: p1 }; }
    if (type === "checkCandidate") { const r0 = Object.hasOwn(raw, "value") ? raw["value"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "ordinal") ? raw["ordinal"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; return { type: "checkCandidate", value: p0, ordinal: p1 }; }
    if (type === "closeExact") { const r0 = Object.hasOwn(raw, "unseenBound") ? raw["unseenBound"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; return { type: "closeExact", unseenBound: p0 }; }
    if (type === "closeBudgeted") { const r0 = Object.hasOwn(raw, "unseenBound") ? raw["unseenBound"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "walkSpent") ? raw["walkSpent"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "touchedBound") ? raw["touchedBound"] : undefined; const p2 = typeof r2 === "number" && Number.isSafeInteger(r2) ? r2 + 0 : undefined; if (p2 === undefined) return undefined; return { type: "closeBudgeted", unseenBound: p0, walkSpent: p1, touchedBound: p2 }; }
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
export function parseState(x: unknown): CandidateSearch | undefined {
  try {
    const parse_RankedCandidate = (v: unknown): RankedCandidate | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 2) return undefined; const f0_r0 = adapter_field_candidateSearch(o0, "value"); const f0_v0 = typeof f0_r0 === "number" && Number.isSafeInteger(f0_r0) ? f0_r0 + 0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_candidateSearch(o0, "ordinal"); const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; return { value: f0_v0, ordinal: f0_v1 }; };
    const parse_CandidateSearch = (v: unknown): CandidateSearch | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 8) return undefined; const f0_r0 = adapter_field_candidateSearch(o0, "phase"); const f0_v0 = (f0_r0 === "Idle" || f0_r0 === "Scanning" || f0_r0 === "Exact" || f0_r0 === "Budgeted") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_candidateSearch(o0, "limit"); const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_candidateSearch(o0, "budget"); const f0_v2 = typeof f0_r2 === "number" && Number.isSafeInteger(f0_r2) ? f0_r2 + 0 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_candidateSearch(o0, "checks"); const f0_v3 = typeof f0_r3 === "number" && Number.isSafeInteger(f0_r3) ? f0_r3 + 0 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_candidateSearch(o0, "kept"); const f0_v4 = ((v1: unknown): RankedCandidate[] | undefined => { if (!Array.isArray(v1)) return undefined; const out1: RankedCandidate[] = new Array(v1.length); for (let i1 = 0; i1 < v1.length; i1++) { const r1 = adapter_field_candidateSearch(v1, i1); const item1 = parse_RankedCandidate(r1); if (item1 === undefined) return undefined; out1[i1] = item1; } return out1; })(f0_r4); if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_candidateSearch(o0, "bestDropped"); const f0_v5 = typeof f0_r5 === "number" && Number.isSafeInteger(f0_r5) ? f0_r5 + 0 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = adapter_field_candidateSearch(o0, "bestDroppedOrdinal"); const f0_v6 = typeof f0_r6 === "number" && Number.isSafeInteger(f0_r6) ? f0_r6 + 0 : undefined; if (f0_v6 === undefined) return undefined; const f0_r7 = adapter_field_candidateSearch(o0, "unseenBound"); const f0_v7 = typeof f0_r7 === "number" && Number.isSafeInteger(f0_r7) ? f0_r7 + 0 : undefined; if (f0_v7 === undefined) return undefined; return { phase: f0_v0, limit: f0_v1, budget: f0_v2, checks: f0_v3, kept: f0_v4, bestDropped: f0_v5, bestDroppedOrdinal: f0_v6, unseenBound: f0_v7 }; };
    const parsed: CandidateSearch | undefined = parse_CandidateSearch(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): CandidateSearch {
  //@ ensures inv(\result)
  return initial;
}

/** The list without the element at index `i`, or unchanged if outside the list. @throws {never} */
//@ pure
export function removeAt0_candidateSearch(xs: RankedCandidate[], i: number): RankedCandidate[] {
  return 0 <= i && i < xs.length ? xs.slice(0, i).concat(xs.slice(i + 1)) : xs;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_candidateSearch(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}

/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set). @throws {never} */
export function equal_candidateSearch(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equal_candidateSearch(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => Object.hasOwn(b, k) && equal_candidateSearch((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
