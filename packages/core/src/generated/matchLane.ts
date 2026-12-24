// GENERATED from spec/matchLane.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type UtilityTerm as pairValue_UtilityTerm, type PairSide as pairValue_PairSide, type PairRules as pairValue_PairRules, pairValueScale as pairValue_pairValueScale, boundedValue as pairValue_boundedValue, coverageValue as pairValue_coverageValue, closenessValue as pairValue_closenessValue, utilityTermWeight as pairValue_utilityTermWeight, directedUtility as pairValue_directedUtility, lawUtilityTermsBounded as pairValue_lawUtilityTermsBounded, lawDirectedUtilityBounded as pairValue_lawDirectedUtilityBounded, harmonicValue as pairValue_harmonicValue, lawHarmonicBetweenSides as pairValue_lawHarmonicBetweenSides, lawHarmonicMonotone as pairValue_lawHarmonicMonotone, noPairValue as pairValue_noPairValue, pairAdmissible as pairValue_pairAdmissible, pairValue as pairValue_pairValue, lawNoOneSidedPair as pairValue_lawNoOneSidedPair, lawPairValueSymmetric as pairValue_lawPairValueSymmetric, lawPairValueBounded as pairValue_lawPairValueBounded, standingGap as pairValue_standingGap, parityAllowed as pairValue_parityAllowed, lawParityHolds as pairValue_lawParityHolds, parityPenalty as pairValue_parityPenalty, lawSmallerGapNeverWorse as pairValue_lawSmallerGapNeverWorse, exchangeBalanced as pairValue_exchangeBalanced, lawBalancedExchange as pairValue_lawBalancedExchange } from "./pairValue.ts";

/** Story: Peers meet as equals / Each lane is a peer lane or a two-sided lane (spec/matchLane.md) */
export type MatchLane = "Friend" | "Love" | "Cofounder" | "Intro" | "Hire" | "Gig" | "Mentor" | "Invest" | "Exchange";
/** Story: Peers meet as equals / Each lane is a peer lane or a two-sided lane (spec/matchLane.md) */
export type LaneShape = "Peers" | "TwoSided";
/** Story: Peers meet as equals / Each lane is a peer lane or a two-sided lane (spec/matchLane.md) */
export type LaneSide = "Peer" | "Offering" | "Seeking";
/** Story: Peers meet as equals / Every lane keeps its rules and bounds in one table (spec/matchLane.md) */
export interface LaneLimits { rules: pairValue_PairRules; standingOffset: number; weeklyCapacity: number; searchLimit: number; searchBudget: number; circleMinimum: number; circleMaximum: number; circlePairFloor: number }
/** Story: Peers meet as equals / Each lane weighs the four utility terms (spec/matchLane.md) */
export interface LaneWeights { complement: number; affinity: number; closeness: number; pack: number }

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/matchLane.md","transitions":{},"guards":{},"schemas":{"MatchLane":"Story: Peers meet as equals / Each lane is a peer lane or a two-sided lane","LaneShape":"Story: Peers meet as equals / Each lane is a peer lane or a two-sided lane","LaneSide":"Story: Peers meet as equals / Each lane is a peer lane or a two-sided lane","LaneLimits":"Story: Peers meet as equals / Every lane keeps its rules and bounds in one table","LaneWeights":"Story: Peers meet as equals / Each lane weighs the four utility terms"}};

/** Story: Peers meet as equals / Every lane keeps its rules and bounds in one table (spec/matchLane.md) */
export const standingCeiling: number = 100;
/** Story: Peers meet as equals / Every lane keeps its rules and bounds in one table (spec/matchLane.md) */
export const standingUncertaintyCeiling: number = 20;

/** Story: Peers meet as equals / Each lane is a peer lane or a two-sided lane (spec/matchLane.md) @throws {never} */
//@ pure
export function laneShape(lane: MatchLane): LaneShape {
  return lane === "Friend" ? "Peers" : lane === "Love" ? "Peers" : lane === "Cofounder" ? "Peers" : lane === "Intro" ? "Peers" : lane === "Hire" ? "TwoSided" : lane === "Gig" ? "TwoSided" : lane === "Mentor" ? "TwoSided" : lane === "Invest" ? "TwoSided" : "TwoSided";
}

/** Story: Peers meet as equals / Two members pair only on compatible sides of the same lane (spec/matchLane.md) @throws {never} */
//@ pure
export function laneSidesCompatible(lane: MatchLane, side: LaneSide, other: LaneSide): boolean {
  return laneShape(lane) === "Peers" ? side === "Peer" && other === "Peer" : (side === "Offering" && other === "Seeking") || (side === "Seeking" && other === "Offering");
}

/** Story: Peers meet as equals / Two members pair only on compatible sides of the same lane (spec/matchLane.md) @throws {never} */
//@ pure
export function lawLaneSidesSymmetric(lane: MatchLane, laneNearRole: LaneSide, laneFarRole: LaneSide): boolean {
  //@ ensures \result === true
  return laneSidesCompatible(lane, laneNearRole, laneFarRole) === laneSidesCompatible(lane, laneFarRole, laneNearRole);
}

/** Story: Peers meet as equals / Every lane keeps its rules and bounds in one table (spec/matchLane.md) @throws {never} */
//@ pure
export function laneLimits(lane: MatchLane): LaneLimits {
  return lane === "Friend" ? ({ rules: ({ utilityFloor: 150, parityBand: 100, parityFreeGap: 100, parityPenaltyPerPoint: 0, balanceRequired: false, exchangeFloor: 0, balanceTolerancePercent: 100 } as pairValue_PairRules), standingOffset: 0, weeklyCapacity: 3, searchLimit: 12, searchBudget: 600, circleMinimum: 3, circleMaximum: 6, circlePairFloor: 150 } as LaneLimits) : lane === "Love" ? ({ rules: ({ utilityFloor: 350, parityBand: 15, parityFreeGap: 10, parityPenaltyPerPoint: 10, balanceRequired: false, exchangeFloor: 0, balanceTolerancePercent: 100 } as pairValue_PairRules), standingOffset: 0, weeklyCapacity: 2, searchLimit: 10, searchBudget: 600, circleMinimum: 0, circleMaximum: 0, circlePairFloor: 0 } as LaneLimits) : lane === "Cofounder" ? ({ rules: ({ utilityFloor: 400, parityBand: 20, parityFreeGap: 8, parityPenaltyPerPoint: 10, balanceRequired: true, exchangeFloor: 200, balanceTolerancePercent: 50 } as pairValue_PairRules), standingOffset: 0, weeklyCapacity: 2, searchLimit: 10, searchBudget: 600, circleMinimum: 0, circleMaximum: 0, circlePairFloor: 0 } as LaneLimits) : lane === "Intro" ? ({ rules: ({ utilityFloor: 350, parityBand: 20, parityFreeGap: 8, parityPenaltyPerPoint: 10, balanceRequired: true, exchangeFloor: 200, balanceTolerancePercent: 50 } as pairValue_PairRules), standingOffset: 0, weeklyCapacity: 3, searchLimit: 12, searchBudget: 600, circleMinimum: 3, circleMaximum: 6, circlePairFloor: 400 } as LaneLimits) : lane === "Hire" ? ({ rules: ({ utilityFloor: 400, parityBand: 22, parityFreeGap: 5, parityPenaltyPerPoint: 15, balanceRequired: false, exchangeFloor: 0, balanceTolerancePercent: 100 } as pairValue_PairRules), standingOffset: 0, weeklyCapacity: 3, searchLimit: 10, searchBudget: 600, circleMinimum: 0, circleMaximum: 0, circlePairFloor: 0 } as LaneLimits) : lane === "Gig" ? ({ rules: ({ utilityFloor: 300, parityBand: 45, parityFreeGap: 20, parityPenaltyPerPoint: 4, balanceRequired: false, exchangeFloor: 0, balanceTolerancePercent: 100 } as pairValue_PairRules), standingOffset: 0, weeklyCapacity: 5, searchLimit: 10, searchBudget: 600, circleMinimum: 0, circleMaximum: 0, circlePairFloor: 0 } as LaneLimits) : lane === "Mentor" ? ({ rules: ({ utilityFloor: 350, parityBand: 15, parityFreeGap: 5, parityPenaltyPerPoint: 10, balanceRequired: false, exchangeFloor: 0, balanceTolerancePercent: 100 } as pairValue_PairRules), standingOffset: 25, weeklyCapacity: 2, searchLimit: 8, searchBudget: 400, circleMinimum: 0, circleMaximum: 0, circlePairFloor: 0 } as LaneLimits) : lane === "Invest" ? ({ rules: ({ utilityFloor: 400, parityBand: 15, parityFreeGap: 5, parityPenaltyPerPoint: 15, balanceRequired: false, exchangeFloor: 0, balanceTolerancePercent: 100 } as pairValue_PairRules), standingOffset: 0, weeklyCapacity: 2, searchLimit: 8, searchBudget: 400, circleMinimum: 0, circleMaximum: 0, circlePairFloor: 0 } as LaneLimits) : ({ rules: ({ utilityFloor: 250, parityBand: 100, parityFreeGap: 100, parityPenaltyPerPoint: 0, balanceRequired: false, exchangeFloor: 0, balanceTolerancePercent: 100 } as pairValue_PairRules), standingOffset: 0, weeklyCapacity: 5, searchLimit: 12, searchBudget: 600, circleMinimum: 0, circleMaximum: 0, circlePairFloor: 0 } as LaneLimits);
}

/** Story: Peers meet as equals / Every lane keeps its rules and bounds in one table (spec/matchLane.md) @throws {never} */
//@ pure
export function lawLaneLimitsWellFormed(lane: MatchLane): boolean {
  //@ ensures \result === true
  const local_0: LaneLimits = laneLimits(lane);
  const local_1: pairValue_PairRules = local_0.rules;
  return 0 <= local_1.utilityFloor && local_1.utilityFloor <= pairValue_pairValueScale && 0 <= local_1.exchangeFloor && local_1.exchangeFloor <= pairValue_pairValueScale && (!local_1.balanceRequired || local_1.exchangeFloor > 0) && 0 <= local_1.balanceTolerancePercent && local_1.balanceTolerancePercent <= 100 && 0 <= local_1.parityFreeGap && local_1.parityFreeGap <= local_1.parityBand && local_1.parityBand <= standingCeiling && 0 <= local_1.parityPenaltyPerPoint && 0 <= local_0.standingOffset && local_0.standingOffset <= standingCeiling && local_0.weeklyCapacity > 0 && local_0.searchLimit > 0 && local_0.searchBudget > 0 && local_0.searchLimit <= local_0.searchBudget && ((local_0.circleMinimum === 0 && local_0.circleMaximum === 0 && local_0.circlePairFloor === 0) || (3 <= local_0.circleMinimum && local_0.circleMinimum <= local_0.circleMaximum && local_0.circleMaximum <= 6 && 0 < local_0.circlePairFloor && local_0.circlePairFloor <= pairValue_pairValueScale));
}

/** Story: Peers meet as equals / Each lane weighs the four utility terms (spec/matchLane.md) @throws {never} */
//@ pure
export function laneWeights(lane: MatchLane): LaneWeights {
  return lane === "Friend" ? ({ complement: 1, affinity: 6, closeness: 2, pack: 1 } as LaneWeights) : lane === "Love" ? ({ complement: 3, affinity: 2, closeness: 2, pack: 3 } as LaneWeights) : lane === "Cofounder" ? ({ complement: 5, affinity: 2, closeness: 2, pack: 1 } as LaneWeights) : lane === "Intro" ? ({ complement: 6, affinity: 2, closeness: 1, pack: 1 } as LaneWeights) : lane === "Hire" ? ({ complement: 6, affinity: 1, closeness: 2, pack: 1 } as LaneWeights) : lane === "Gig" ? ({ complement: 6, affinity: 1, closeness: 1, pack: 2 } as LaneWeights) : lane === "Mentor" ? ({ complement: 5, affinity: 3, closeness: 1, pack: 1 } as LaneWeights) : lane === "Invest" ? ({ complement: 6, affinity: 2, closeness: 1, pack: 1 } as LaneWeights) : ({ complement: 6, affinity: 2, closeness: 1, pack: 1 } as LaneWeights);
}

/** Story: Peers meet as equals / Each lane weighs the four utility terms (spec/matchLane.md) @throws {never} */
//@ pure
export function lawLaneWeightsWellFormed(lane: MatchLane): boolean {
  //@ ensures \result === true
  const local_2: LaneWeights = laneWeights(lane);
  return 0 <= local_2.complement && 0 <= local_2.affinity && 0 <= local_2.closeness && 0 <= local_2.pack && exact_matchLane(exact_matchLane(exact_matchLane(local_2.complement + local_2.affinity) + local_2.closeness) + local_2.pack) > 0;
}

/** Story: Two sides meet across a role / The offering side sits above the seeking side by the lane's offset (spec/matchLane.md) @throws {never} */
//@ pure
export function laneOffset(lane: MatchLane, side: LaneSide): number {
  const local_3 = laneLimits(lane).standingOffset;
  return side === "Offering" ? local_3 : (side === "Seeking" ? exact_matchLane(0 - local_3) : 0);
}

/** Story: Two sides meet across a role / The offering side sits above the seeking side by the lane's offset (spec/matchLane.md) @throws {never} */
//@ pure
export function lawLaneOffsetAntisymmetric(lane: MatchLane, laneNearRole: LaneSide, laneFarRole: LaneSide): boolean {
  //@ ensures \result === true
  return !laneSidesCompatible(lane, laneNearRole, laneFarRole) || laneOffset(lane, laneNearRole) === exact_matchLane(0 - laneOffset(lane, laneFarRole));
}

/** Story: Two sides meet across a role / A lane pair value is the same from both sides (spec/matchLane.md) @throws {never} */
//@ pure
export function lanePairValue(lane: MatchLane, side: pairValue_PairSide, sideRole: LaneSide, other: pairValue_PairSide, otherRole: LaneSide): number {
  return laneSidesCompatible(lane, sideRole, otherRole) ? pairValue_pairValue(side, other, laneOffset(lane, sideRole), laneLimits(lane).rules) : pairValue_noPairValue;
}

/** Story: Two sides meet across a role / A lane pair value is the same from both sides (spec/matchLane.md) @throws {never} */
//@ pure
export function lawLanePairValueSymmetric(lane: MatchLane, laneNear: pairValue_PairSide, laneNearRole: LaneSide, laneFar: pairValue_PairSide, laneFarRole: LaneSide): boolean {
  //@ ensures \result === true
  return lanePairValue(lane, laneNear, laneNearRole, laneFar, laneFarRole) === lanePairValue(lane, laneFar, laneFarRole, laneNear, laneNearRole);
}

/** Story: Each app offers its own lanes / Each app offers a fixed set of lanes (spec/matchLane.md) @throws {never} */
//@ pure
export function laneOffered(app: string, lane: MatchLane): boolean {
  return lane === "Friend" ? app === "friendship" || app === "ntwrk" : lane === "Love" ? app === "love" : lane === "Cofounder" ? app === "career" || app === "ntwrk" : lane === "Intro" ? app === "ntwrk" : lane === "Hire" ? app === "career" : lane === "Gig" ? app === "career" : lane === "Mentor" ? app === "ntwrk" : lane === "Invest" ? app === "ntwrk" : app === "ntwrk";
}

/** Story: Each app offers its own lanes / Each app offers a fixed set of lanes (spec/matchLane.md) @throws {never} */
//@ pure
export function lawEveryAppHasALane(app: string): boolean {
  //@ ensures \result === true
  return !(app === "ntwrk" || app === "love" || app === "career" || app === "friendship") || (laneOffered(app, "Friend") || laneOffered(app, "Love") || laneOffered(app, "Cofounder") || laneOffered(app, "Intro") || laneOffered(app, "Hire") || laneOffered(app, "Gig") || laneOffered(app, "Mentor") || laneOffered(app, "Invest") || laneOffered(app, "Exchange"));
}

/** Story: Friendship lanes offer teen introductions / Only the friendship lanes of friends.help and ntwrk admit a teen introduction (spec/matchLane.md) @throws {never} */
//@ pure
export function teenFriendApp(app: string): boolean {
  return app === "friendship" || app === "ntwrk";
}

/** Story: Friendship lanes offer teen introductions / Only the friendship lanes of friends.help and ntwrk admit a teen introduction (spec/matchLane.md) @throws {never} */
//@ pure
export function teenFriendLane(app: string, lane: MatchLane): boolean {
  return teenFriendApp(app) && lane === "Friend";
}

/** Story: Friendship lanes offer teen introductions / Only the friendship lanes of friends.help and ntwrk admit a teen introduction (spec/matchLane.md) @throws {never} */
//@ pure
export function teenFriendCategory(app: string, category: string): boolean {
  return (app === "friendship" && (category === "social" || category === "hobby")) || (app === "ntwrk" && category === "social");
}

/** Story: Friendship lanes offer teen introductions / Only the friendship lanes of friends.help and ntwrk admit a teen introduction (spec/matchLane.md) @throws {never} */
//@ pure
export function teenGroupPlanApp(app: string): boolean {
  return app === "friendship";
}

/** Story: Friendship lanes offer teen introductions / Only the friendship lanes of friends.help and ntwrk admit a teen introduction (spec/matchLane.md) @throws {never} */
//@ pure
export function lawTeenLanesOnlyInFriendApps(app: string, lane: MatchLane, category: string): boolean {
  //@ ensures \result === true
  return !(teenFriendLane(app, lane) || teenFriendCategory(app, category) || teenGroupPlanApp(app)) || (app === "friendship" || app === "ntwrk");
}

/** Story: Friendship lanes offer teen introductions / Only the friendship lanes of friends.help and ntwrk admit a teen introduction (spec/matchLane.md) @throws {never} */
//@ pure
export function lawNoTeenOnLoveOrCareer(lane: MatchLane, category: string): boolean {
  //@ ensures \result === true
  return !(teenFriendLane("love", lane) || teenFriendLane("career", lane) || teenFriendCategory("love", category) || teenFriendCategory("career", category) || teenGroupPlanApp("love") || teenGroupPlanApp("career"));
}

/** Story: Friendship lanes offer teen introductions / Only the friendship lanes of friends.help and ntwrk admit a teen introduction (spec/matchLane.md) @throws {never} */
//@ pure
export function lawTeenFriendLaneSameOnBothApps(lane: MatchLane): boolean {
  //@ ensures \result === true
  return teenFriendLane("friendship", lane) === teenFriendLane("ntwrk", lane);
}

/** Story: Friendship lanes offer teen introductions / Only the friendship lanes of friends.help and ntwrk admit a teen introduction (spec/matchLane.md) @throws {never} */
//@ pure
export function lawNtwrkTeenCategoryIsSocial(category: string): boolean {
  //@ ensures \result === true
  return !teenFriendCategory("ntwrk", category) || category === "social";
}

/** Story: Friendship lanes offer teen introductions / Only the friendship lanes of friends.help and ntwrk admit a teen introduction (spec/matchLane.md) @throws {never} */
//@ pure
export function lawTeenFriendLaneIsOffered(app: string, lane: MatchLane): boolean {
  //@ ensures \result === true
  return !teenFriendLane(app, lane) || laneOffered(app, lane);
}

/** Story: Friendship lanes offer teen introductions / Only the friendship lanes of friends.help and ntwrk admit a teen introduction (spec/matchLane.md) @throws {never} */
//@ pure
export function lawTeenPlansOnlyOnFriendship(app: string): boolean {
  //@ ensures \result === true
  return !teenGroupPlanApp(app) || app === "friendship";
}

/** Story: Friendship lanes offer teen introductions / A teen is never in a date, work or exchange lane (spec/matchLane.md) @throws {never} */
//@ pure
export function lawNoTeenDateOrWork(app: string): boolean {
  //@ ensures \result === true
  return !teenFriendLane(app, "Love") && !teenFriendLane(app, "Hire") && !teenFriendLane(app, "Gig") && !teenFriendLane(app, "Cofounder") && !teenFriendLane(app, "Invest") && !teenFriendLane(app, "Mentor") && !teenFriendLane(app, "Intro") && !teenFriendCategory(app, "romance") && !teenFriendCategory(app, "professional");
}

/** Story: Friendship lanes offer teen introductions / A teen is never in a date, work or exchange lane (spec/matchLane.md) @throws {never} */
//@ pure
export function lawNoTeenExchange(app: string): boolean {
  //@ ensures \result === true
  return !teenFriendLane(app, "Exchange");
}

/** Story: Friendship lanes offer teen introductions / Only a known friendship generator makes a teen item (spec/matchLane.md) @throws {never} */
//@ pure
export function teenGenerator(app: string, generator: string): boolean {
  return (app === "ntwrk" && (generator === "intent_to_capability" || generator === "group_composer" || generator === "request")) || (app === "friendship" && (generator === "friend_circle" || generator === "activity_partner" || generator === "request" || generator === "plan" || generator === "friendship_repeat" || generator === "crew"));
}

/** Story: Friendship lanes offer teen introductions / Only a known friendship generator makes a teen item (spec/matchLane.md) @throws {never} */
//@ pure
export function lawTeenGeneratorOnlyInFriendApps(app: string, generator: string): boolean {
  //@ ensures \result === true
  return !teenGenerator(app, generator) || teenFriendApp(app);
}

/** Story: Friendship lanes offer teen introductions / Only a known friendship generator makes a teen item (spec/matchLane.md) @throws {never} */
//@ pure
export function lawNtwrkHasNoTeenPlans(generator: string): boolean {
  //@ ensures \result === true
  return !(generator === "plan" || generator === "friendship_repeat" || generator === "crew") || !teenGenerator("ntwrk", generator);
}

/** Story: Friendship lanes offer teen introductions / Only a known friendship generator makes a teen item (spec/matchLane.md) @throws {never} */
//@ pure
export function lawRepeatsAndContributorsNeverTeen(app: string): boolean {
  //@ ensures \result === true
  return !(teenGenerator(app, "second_encounter") || teenGenerator(app, "same_table_again") || teenGenerator(app, "event_anchor") || teenGenerator(app, "warm_path") || teenGenerator(app, "help_request") || teenGenerator(app, "newcomer_welcome") || teenGenerator(app, "network_growth") || teenGenerator(app, "gathering_second_encounter") || teenGenerator(app, "player") || teenGenerator(app, "worker_to_gigs") || teenGenerator(app, "gig_to_workers") || teenGenerator(app, "exchange_match"));
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_matchLane(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}
