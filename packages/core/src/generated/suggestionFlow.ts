// GENERATED from spec/suggestionFlow.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Score venues with mode-specific weights / Compute a bounded 0..100 score with capped niche-hobby bonus on dates (spec/suggestionFlow.md) */
export interface ModeVenueScoreInput { scoreMode: string; activityFit: number; groupRubric: number; loveVibeFit: number; personaScore: number; travelScore: number; budgetFit: number; safetyAcoustics: number; bothShareHighHobbyAffinity: boolean; bothOptedIntoActivityDates: boolean; nicheHobbyBonus: number; midpointBonus: number }

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/suggestionFlow.md","transitions":{},"guards":{},"schemas":{"ModeVenueScoreInput":"Story: Score venues with mode-specific weights / Compute a bounded 0..100 score with capped niche-hobby bonus on dates"}};

/** Story: Bound suggestion pivots and prevent repeats / Allow a suggestion pivot only below three pivots and for unvisited, unrejected venues (spec/suggestionFlow.md) */
export const maxSuggestionPivots: number = 3;

/** Story: Bound suggestion pivots and prevent repeats / Allow a suggestion pivot only below three pivots and for unvisited, unrejected venues (spec/suggestionFlow.md) @throws {never} */
//@ pure
export function clampSuggestionScore(value: number, low: number, high: number): number {
  return value < low ? low : (value > high ? high : value);
}

/** Story: Bound suggestion pivots and prevent repeats / Allow a suggestion pivot only below three pivots and for unvisited, unrejected venues (spec/suggestionFlow.md) @throws {never} */
//@ pure
export function canPivotSuggestion(pivotsUsed: number, candidateAlreadyRejected: boolean, candidateAlreadyVisited: boolean): boolean {
  return pivotsUsed >= 0 && pivotsUsed < maxSuggestionPivots && !candidateAlreadyRejected && !candidateAlreadyVisited;
}

/** Story: Bound suggestion pivots and prevent repeats / Allow a suggestion pivot only below three pivots and for unvisited, unrejected venues (spec/suggestionFlow.md) @throws {never} */
//@ pure
export function nextSuggestionAction(pivotsUsed: number, remainingCandidates: number): string {
  return pivotsUsed < 0 || pivotsUsed >= maxSuggestionPivots || remainingCandidates <= 0 ? "ask_user_spot_or_pause" : "propose_next";
}

/** Story: Bound suggestion pivots and prevent repeats / Allow a suggestion pivot only below three pivots and for unvisited, unrejected venues (spec/suggestionFlow.md) @throws {never} */
//@ pure
export function lawSuggestionPivotsBounded(pivotsUsed: number, candidateAlreadyRejected: boolean, candidateAlreadyVisited: boolean): boolean {
  //@ ensures \result === true
  return !canPivotSuggestion(pivotsUsed, candidateAlreadyRejected, candidateAlreadyVisited) || (pivotsUsed >= 0 && pivotsUsed < maxSuggestionPivots && !candidateAlreadyRejected && !candidateAlreadyVisited);
}

/** Story: Bound suggestion pivots and prevent repeats / Allow a suggestion pivot only below three pivots and for unvisited, unrejected venues (spec/suggestionFlow.md) @throws {never} */
//@ pure
export function lawNextSuggestionStopsAtLimitOrEmpty(pivotsUsed: number, remainingCandidates: number): boolean {
  //@ ensures \result === true
  return !(pivotsUsed >= maxSuggestionPivots || pivotsUsed < 0 || remainingCandidates <= 0) || nextSuggestionAction(pivotsUsed, remainingCandidates) === "ask_user_spot_or_pause";
}

/** Story: Route local supply by density and enforce date activity red lines / Classify local supply into dense, medium, or sparse tiers (spec/suggestionFlow.md) @throws {never} */
//@ pure
export function computeDensityTier(appKind: string, qualifiedLocalCount: number): string {
  return appKind === "love" ? (qualifiedLocalCount >= 3 ? "dense" : (qualifiedLocalCount >= 1 ? "medium" : "sparse")) : (qualifiedLocalCount >= 6 ? "dense" : (qualifiedLocalCount >= 2 ? "medium" : "sparse"));
}

/** Story: Route local supply by density and enforce date activity red lines / Classify local supply into dense, medium, or sparse tiers (spec/suggestionFlow.md) @throws {never} */
//@ pure
export function lawFriendshipDensityTierThresholds(qualifiedLocalCount: number): boolean {
  //@ ensures \result === true
  return (!(qualifiedLocalCount >= 6) || computeDensityTier("friendship", qualifiedLocalCount) === "dense") && (!(qualifiedLocalCount >= 2 && qualifiedLocalCount <= 5) || computeDensityTier("friendship", qualifiedLocalCount) === "medium") && (!(qualifiedLocalCount <= 1) || computeDensityTier("friendship", qualifiedLocalCount) === "sparse");
}

/** Story: Route local supply by density and enforce date activity red lines / Classify local supply into dense, medium, or sparse tiers (spec/suggestionFlow.md) @throws {never} */
//@ pure
export function lawLoveDensityTierThresholds(qualifiedLocalCount: number): boolean {
  //@ ensures \result === true
  return (!(qualifiedLocalCount >= 3) || computeDensityTier("love", qualifiedLocalCount) === "dense") && (!(qualifiedLocalCount >= 1 && qualifiedLocalCount <= 2) || computeDensityTier("love", qualifiedLocalCount) === "medium") && (!(qualifiedLocalCount <= 0) || computeDensityTier("love", qualifiedLocalCount) === "sparse");
}

/** Story: Route local supply by density and enforce date activity red lines / Exclude alcohol, high-walking, loud, and after-dark date activities when red lines apply (spec/suggestionFlow.md) @throws {never} */
//@ pure
export function loveActivityAllowed(activityKind: string, anyStrictSober: boolean, anyNonDrinker: boolean, anyLowWalking: boolean, anyLowNoise: boolean, anyDaytimeOnly: boolean, isAfterDark: boolean): boolean {
  const local_0 = activityKind === "drinks" || activityKind === "wine_bar" || activityKind === "cocktail" || activityKind === "bar" || activityKind === "brewery";
  const local_1 = activityKind === "hike" || activityKind === "long_walk" || activityKind === "climbing" || activityKind === "walk";
  const local_2 = activityKind === "live_music" || activityKind === "comedy";
  return local_0 && (anyStrictSober || anyNonDrinker) ? false : (local_1 && anyLowWalking ? false : (local_2 && (anyLowNoise || anyDaytimeOnly) ? false : (activityKind === "outdoor_night_walk" && anyDaytimeOnly ? false : (anyDaytimeOnly && isAfterDark ? false : true))));
}

/** Story: Route local supply by density and enforce date activity red lines / Exclude alcohol, high-walking, loud, and after-dark date activities when red lines apply (spec/suggestionFlow.md) @throws {never} */
//@ pure
export function lawSoberOrNonDrinkerNeverGetsDrinksActivity(anyStrictSober: boolean, anyNonDrinker: boolean, anyLowWalking: boolean, anyLowNoise: boolean, anyDaytimeOnly: boolean, isAfterDark: boolean): boolean {
  //@ ensures \result === true
  return !(anyStrictSober || anyNonDrinker) || (!loveActivityAllowed("drinks", anyStrictSober, anyNonDrinker, anyLowWalking, anyLowNoise, anyDaytimeOnly, isAfterDark) && !loveActivityAllowed("wine_bar", anyStrictSober, anyNonDrinker, anyLowWalking, anyLowNoise, anyDaytimeOnly, isAfterDark) && !loveActivityAllowed("cocktail", anyStrictSober, anyNonDrinker, anyLowWalking, anyLowNoise, anyDaytimeOnly, isAfterDark));
}

/** Story: Route local supply by density and enforce date activity red lines / Exclude alcohol, high-walking, loud, and after-dark date activities when red lines apply (spec/suggestionFlow.md) @throws {never} */
//@ pure
export function lawLowWalkingForbidsHike(anyStrictSober: boolean, anyNonDrinker: boolean, anyLowNoise: boolean, anyDaytimeOnly: boolean, isAfterDark: boolean): boolean {
  //@ ensures \result === true
  return !loveActivityAllowed("hike", anyStrictSober, anyNonDrinker, true, anyLowNoise, anyDaytimeOnly, isAfterDark) && !loveActivityAllowed("climbing", anyStrictSober, anyNonDrinker, true, anyLowNoise, anyDaytimeOnly, isAfterDark) && !loveActivityAllowed("walk", anyStrictSober, anyNonDrinker, true, anyLowNoise, anyDaytimeOnly, isAfterDark);
}

/** Story: Route local supply by density and enforce date activity red lines / Exclude alcohol, high-walking, loud, and after-dark date activities when red lines apply (spec/suggestionFlow.md) @throws {never} */
//@ pure
export function lawLowNoiseOrDaytimeForbidsLoudActivities(anyStrictSober: boolean, anyNonDrinker: boolean, anyLowWalking: boolean, anyLowNoise: boolean, anyDaytimeOnly: boolean, isAfterDark: boolean): boolean {
  //@ ensures \result === true
  return !(anyLowNoise || anyDaytimeOnly) || (!loveActivityAllowed("live_music", anyStrictSober, anyNonDrinker, anyLowWalking, anyLowNoise, anyDaytimeOnly, isAfterDark) && !loveActivityAllowed("comedy", anyStrictSober, anyNonDrinker, anyLowWalking, anyLowNoise, anyDaytimeOnly, isAfterDark));
}

/** Story: Route local supply by density and enforce date activity red lines / Exclude alcohol, high-walking, loud, and after-dark date activities when red lines apply (spec/suggestionFlow.md) @throws {never} */
//@ pure
export function lawDaytimeOnlyForbidsAfterDark(activityKind: string, anyStrictSober: boolean, anyNonDrinker: boolean, anyLowWalking: boolean, anyLowNoise: boolean): boolean {
  //@ ensures \result === true
  return !loveActivityAllowed(activityKind, anyStrictSober, anyNonDrinker, anyLowWalking, anyLowNoise, true, true);
}

/** Story: Score venues with mode-specific weights / Compute a bounded 0..100 score with capped niche-hobby bonus on dates (spec/suggestionFlow.md) @throws {never} */
//@ pure
export function loveNicheHobbyBonus(bothShareHighHobbyAffinity: boolean, bothOptedIntoActivityDates: boolean, requestedBonus: number): number {
  return bothShareHighHobbyAffinity && bothOptedIntoActivityDates ? clampSuggestionScore(requestedBonus, 0, 15) : 0;
}

/** Story: Score venues with mode-specific weights / Compute a bounded 0..100 score with capped niche-hobby bonus on dates (spec/suggestionFlow.md) @throws {never} */
//@ pure
export function modeVenueScore(m: ModeVenueScoreInput): number {
  const local_3 = clampSuggestionScore(m.activityFit, 0, 100);
  const local_4 = clampSuggestionScore(m.groupRubric, 0, 100);
  const local_5 = clampSuggestionScore(m.loveVibeFit, 0, 100);
  const local_6 = clampSuggestionScore(m.personaScore, 0, 100);
  const local_7 = clampSuggestionScore(m.travelScore, 0, 100);
  const local_8 = clampSuggestionScore(m.budgetFit, 0, 100);
  const local_9 = clampSuggestionScore(m.safetyAcoustics, 0, 100);
  const local_10 = clampSuggestionScore(m.midpointBonus, 0, 10);
  const local_11 = quotient_suggestionFlow(exact_suggestionFlow(exact_suggestionFlow(exact_suggestionFlow(exact_suggestionFlow(exact_suggestionFlow(35 * local_3) + exact_suggestionFlow(30 * local_4)) + exact_suggestionFlow(15 * local_7)) + exact_suggestionFlow(10 * local_8)) + exact_suggestionFlow(10 * local_6)), 100);
  const local_12 = quotient_suggestionFlow(exact_suggestionFlow(exact_suggestionFlow(exact_suggestionFlow(exact_suggestionFlow(exact_suggestionFlow(30 * local_5) + exact_suggestionFlow(25 * local_6)) + exact_suggestionFlow(20 * local_7)) + exact_suggestionFlow(15 * local_8)) + exact_suggestionFlow(10 * local_9)), 100);
  const local_13 = loveNicheHobbyBonus(m.bothShareHighHobbyAffinity, m.bothOptedIntoActivityDates, m.nicheHobbyBonus);
  return m.scoreMode === "friendship" ? clampSuggestionScore(exact_suggestionFlow(local_11 + local_10), 0, 100) : clampSuggestionScore(exact_suggestionFlow(exact_suggestionFlow(local_12 + local_13) + local_10), 0, 100);
}

/** Story: Score venues with mode-specific weights / Compute a bounded 0..100 score with capped niche-hobby bonus on dates (spec/suggestionFlow.md) @throws {never} */
//@ pure
export function lawNicheHobbyBonusRequiresMutualOptInAndCap(bothShareHighHobbyAffinity: boolean, bothOptedIntoActivityDates: boolean, requestedBonus: number): boolean {
  //@ ensures \result === true
  const local_14 = loveNicheHobbyBonus(bothShareHighHobbyAffinity, bothOptedIntoActivityDates, requestedBonus);
  return local_14 >= 0 && local_14 <= 15 && (!(!(bothShareHighHobbyAffinity && bothOptedIntoActivityDates)) || local_14 === 0);
}

/** Story: Score venues with mode-specific weights / Compute a bounded 0..100 score with capped niche-hobby bonus on dates (spec/suggestionFlow.md) @throws {never} */
//@ pure
export function lawModeVenueScoreBounded(m: ModeVenueScoreInput): boolean {
  //@ ensures \result === true
  const local_15 = modeVenueScore(m);
  return local_15 >= 0 && local_15 <= 100;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_suggestionFlow(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}

/** Whole-number division as Quint does it: towards zero. */
//@ pure
export function quotient_suggestionFlow(a: number, b: number): number {
  //@ requires b !== 0
  if (b === 0) throw new RangeError("an integer cannot be divided by zero");
  return (a < 0 === b < 0 ? 1 : -1) * Math.floor(Math.abs(a) / Math.abs(b)) + 0;
}
