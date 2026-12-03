// GENERATED from spec/soloConciergeJourney.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { soloEventAgeAllowed as soloConcierge_soloEventAgeAllowed, soloEventCityAllowed as soloConcierge_soloEventCityAllowed, soloEventEligible as soloConcierge_soloEventEligible, lawYoungSoloListingsNeedAllAges as soloConcierge_lawYoungSoloListingsNeedAllAges, lawTripAwayPreventsLocalSuggestion as soloConcierge_lawTripAwayPreventsLocalSuggestion, maxSoloEventOptions as soloConcierge_maxSoloEventOptions, soloReplyHasRoom as soloConcierge_soloReplyHasRoom, lawSoloReplyHoldsAtMostThree as soloConcierge_lawSoloReplyHoldsAtMostThree, soloEventPrecedes as soloConcierge_soloEventPrecedes, soloReplyReplayAllowed as soloConcierge_soloReplyReplayAllowed, lawChangedSoloReplyCannotReplay as soloConcierge_lawChangedSoloReplyCannotReplay } from "./soloConcierge.ts";
import { type FractionalAgeEvidence as memberAge_FractionalAgeEvidence, type BirthReadings as memberAge_BirthReadings } from "./memberAge.ts";

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) */
export type PublishedCatalog = "NoPublishedEvents" | "FullCatalog" | "ReducedCatalog";
/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) */
export type Audience = "AdultMember" | "YoungerMember";
/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) */
export type PublicListing = "NatureWalk" | "ArtTour" | "HistoryTour";
/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) */
export type CollectedAnswer =
  | { tag: "NoAnswer" }
  | { tag: "Answered"; listings: PublicListing[] };
/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) */
export type ConciergeReplay = "NoReplay" | "ReplayedAnswer" | "RefusedStaleAnswer";
/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) */
export type ConciergeEffect =
  | { tag: "Recommendations"; listings: PublicListing[] }
  | { tag: "NoFittingEvent" }
  | { tag: "ReplayObserved"; result: ConciergeReplay };
/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) */
export interface SoloConciergeJourney { catalog: PublishedCatalog; adultAnswer: CollectedAnswer; youngerAnswer: CollectedAnswer; lastReplay: ConciergeReplay; requests: number; opportunities: number }
/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) */
export interface ConciergeStep { state: SoloConciergeJourney; out: ConciergeEffect[] }

/** One variant per transition in the spec. */
export type Event =
  | { type: "publishCatalog"; catalog: PublishedCatalog }
  | { type: "askForIdeas"; who: Audience }
  | { type: "retryIdeas"; who: Audience };

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) */
export const initial: SoloConciergeJourney = { catalog: "NoPublishedEvents", adultAnswer: ({ tag: "NoAnswer" } as CollectedAnswer), youngerAnswer: ({ tag: "NoAnswer" } as CollectedAnswer), lastReplay: "NoReplay", requests: 0, opportunities: 0 };

/** Every `always` rule at once. Holds initially and after every transition. */
//@ pure
export function inv(current: SoloConciergeJourney): boolean {
  return alwaysSoloDoesNotRecruit(current) && alwaysTheYoungerMemberOnlyReceivesAllAges(current);
}

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) */
//@ pure
export function eligibleListings(catalog: PublishedCatalog, who: Audience): PublicListing[] {
  return catalog === "NoPublishedEvents" ? ([] as PublicListing[]) : (who === "YoungerMember" ? (["NatureWalk"] as PublicListing[]) : (catalog === "FullCatalog" ? (["NatureWalk", "ArtTour", "HistoryTour"] as PublicListing[]) : (["NatureWalk", "HistoryTour"] as PublicListing[])));
}

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) */
//@ pure
export function hasAnswer(a: CollectedAnswer): boolean {
  return a.tag === "NoAnswer" ? false : true;
}

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) */
//@ pure
export function answerListsAre(a: CollectedAnswer, listings: PublicListing[]): boolean {
  return a.tag === "Answered" ? equal_soloConciergeJourney(a.listings, listings) : false;
}

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) */
//@ pure
export function answerFor(s: SoloConciergeJourney, who: Audience): CollectedAnswer {
  return who === "AdultMember" ? s.adultAnswer : s.youngerAnswer;
}

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) */
//@ pure
export function canPublishCatalog(s: SoloConciergeJourney, catalog: PublishedCatalog): boolean {
  return true;
}

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) */
//@ pure
export function publishCatalog(s: SoloConciergeJourney, catalog: PublishedCatalog): ConciergeStep {
  //@ ensures (inv(s) && canPublishCatalog(s, catalog)) ==> alwaysSoloDoesNotRecruit(\result.state)
  //@ ensures (inv(s) && canPublishCatalog(s, catalog)) ==> alwaysTheYoungerMemberOnlyReceivesAllAges(\result.state)
  return { state: ({ ...s, catalog: catalog } as SoloConciergeJourney), out: ([] as ConciergeEffect[]) };
}

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) */
//@ pure
export function canAskForIdeas(s: SoloConciergeJourney, who: Audience): boolean {
  return true;
}

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) */
//@ pure
export function askForIdeas(s: SoloConciergeJourney, who: Audience): ConciergeStep {
  //@ ensures (inv(s) && canAskForIdeas(s, who)) ==> alwaysSoloDoesNotRecruit(\result.state)
  //@ ensures (inv(s) && canAskForIdeas(s, who)) ==> alwaysTheYoungerMemberOnlyReceivesAllAges(\result.state)
  const local_0 = eligibleListings(s.catalog, who);
  const local_1: CollectedAnswer = ({ tag: "Answered", listings: local_0 } as CollectedAnswer);
  return { state: who === "AdultMember" ? ({ ...s, adultAnswer: local_1 } as SoloConciergeJourney) : ({ ...s, youngerAnswer: local_1 } as SoloConciergeJourney), out: ([local_0.length === 0 ? ({ tag: "NoFittingEvent" } as ConciergeEffect) : ({ tag: "Recommendations", listings: local_0 } as ConciergeEffect)] as ConciergeEffect[]) };
}

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) */
//@ pure
export function alwaysSoloDoesNotRecruit(s: SoloConciergeJourney): boolean {
  return s.requests === 0 && s.opportunities === 0;
}

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) */
//@ pure
export function alwaysTheYoungerMemberOnlyReceivesAllAges(s: SoloConciergeJourney): boolean {
  return !hasAnswer(s.youngerAnswer) || answerListsAre(s.youngerAnswer, ([] as PublicListing[])) || answerListsAre(s.youngerAnswer, (["NatureWalk"] as PublicListing[]));
}

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) */
//@ pure
export function sometimesRecommendsThreeEventsToTheAdult(s: SoloConciergeJourney): boolean {
  return answerListsAre(s.adultAnswer, (["NatureWalk", "ArtTour", "HistoryTour"] as PublicListing[]));
}

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) */
//@ pure
export function sometimesRecommendsAnAllAgesEvent(s: SoloConciergeJourney): boolean {
  return answerListsAre(s.youngerAnswer, (["NatureWalk"] as PublicListing[]));
}

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) */
//@ pure
export function sometimesReportsNoFittingEvents(s: SoloConciergeJourney): boolean {
  return answerListsAre(s.adultAnswer, ([] as PublicListing[]));
}

/** Story: Get current public ideas without involving other members / An exact retry must still have the same answer (spec/soloConciergeJourney.md) */
//@ pure
export function canRetryIdeas(s: SoloConciergeJourney, who: Audience): boolean {
  return hasAnswer(answerFor(s, who));
}

/** Story: Get current public ideas without involving other members / An exact retry must still have the same answer (spec/soloConciergeJourney.md) */
//@ pure
export function retryIdeas(s: SoloConciergeJourney, who: Audience): ConciergeStep {
  //@ ensures (inv(s) && canRetryIdeas(s, who)) ==> alwaysSoloDoesNotRecruit(\result.state)
  //@ ensures (inv(s) && canRetryIdeas(s, who)) ==> alwaysTheYoungerMemberOnlyReceivesAllAges(\result.state)
  const local_2: CollectedAnswer = answerFor(s, who);
  const local_3 = answerListsAre(local_2, eligibleListings(s.catalog, who));
  const local_4: ConciergeReplay = soloConcierge_soloReplyReplayAllowed(hasAnswer(local_2), local_3) ? "ReplayedAnswer" : "RefusedStaleAnswer";
  return { state: ({ ...s, lastReplay: local_4 } as SoloConciergeJourney), out: ([({ tag: "ReplayObserved", result: local_4 } as ConciergeEffect)] as ConciergeEffect[]) };
}

/** Story: Get current public ideas without involving other members / An exact retry must still have the same answer (spec/soloConciergeJourney.md) */
//@ pure
export function sometimesReplaysACurrentAnswer(s: SoloConciergeJourney): boolean {
  return s.lastReplay === "ReplayedAnswer";
}

/** Story: Get current public ideas without involving other members / An exact retry must still have the same answer (spec/soloConciergeJourney.md) */
//@ pure
export function sometimesRefusesAStaleAnswer(s: SoloConciergeJourney): boolean {
  return s.lastReplay === "RefusedStaleAnswer";
}

/** Do the rules allow this event in this state? */
//@ pure
export function enabled(current: SoloConciergeJourney, event: Event): boolean {
  if (event.type === "publishCatalog") return canPublishCatalog(current, event.catalog);
  if (event.type === "askForIdeas") return canAskForIdeas(current, event.who);
  if (event.type === "retryIdeas") return canRetryIdeas(current, event.who);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged; the result holds the state and what the event output. */
//@ pure
export function step(current: SoloConciergeJourney, event: Event): ConciergeStep {
  //@ requires inv(current)
  //@ ensures inv(\result.state)
  if (event.type === "publishCatalog") return canPublishCatalog(current, event.catalog) ? publishCatalog(current, event.catalog) : { state: current, out: ([] as ConciergeEffect[]) };
  if (event.type === "askForIdeas") return canAskForIdeas(current, event.who) ? askForIdeas(current, event.who) : { state: current, out: ([] as ConciergeEffect[]) };
  if (event.type === "retryIdeas") return canRetryIdeas(current, event.who) ? retryIdeas(current, event.who) : { state: current, out: ([] as ConciergeEffect[]) };
  return { state: current, out: ([] as ConciergeEffect[]) };
}

/**
 * Turn an untrusted value into an event, or undefined if it is not one. Use it wherever events enter the program:
 * the proofs assume whole numbers and plain data, and this is what makes that true. The result is a fresh copy
 * with exactly the fields the event has, so nothing the caller keeps can change it afterwards.
 */
//@ skip
export function parseEvent(x: unknown): Event | undefined {
  try {
    if (typeof x !== "object" || x === null || Array.isArray(x)) return undefined;
    const raw = x as Record<string, unknown>;
    const type = Object.hasOwn(raw, "type") ? raw.type : undefined;
    if (type === "publishCatalog") { const r0 = Object.hasOwn(raw, "catalog") ? raw["catalog"] : undefined; const p0 = (r0 === "NoPublishedEvents" || r0 === "FullCatalog" || r0 === "ReducedCatalog") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "publishCatalog", catalog: p0 }; }
    if (type === "askForIdeas") { const r0 = Object.hasOwn(raw, "who") ? raw["who"] : undefined; const p0 = (r0 === "AdultMember" || r0 === "YoungerMember") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "askForIdeas", who: p0 }; }
    if (type === "retryIdeas") { const r0 = Object.hasOwn(raw, "who") ? raw["who"] : undefined; const p0 = (r0 === "AdultMember" || r0 === "YoungerMember") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "retryIdeas", who: p0 }; }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Turn an untrusted value, such as a state loaded from storage, into a state, or undefined if it is not one. It must
 * have exactly the state's shape (no other fields, whole numbers that are safe integers, sets that hold nothing
 * twice, maps as records whose keys carry the "$" every key carries here) and satisfy every `always` rule. The
 * result is a fresh copy, so nothing the caller keeps can change it afterwards.
 */
//@ skip
export function parseState(x: unknown): SoloConciergeJourney | undefined {
  try {
    const parsed: SoloConciergeJourney | undefined = ((v0: unknown): SoloConciergeJourney | undefined => { if (typeof v0 !== "object" || v0 === null || Array.isArray(v0)) return undefined; const o0 = v0 as Record<string, unknown>; if (Object.keys(o0).length !== 6) return undefined; const f0_r0 = Object.hasOwn(o0, "catalog") ? o0["catalog"] : undefined; const f0_v0 = (f0_r0 === "NoPublishedEvents" || f0_r0 === "FullCatalog" || f0_r0 === "ReducedCatalog") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "adultAnswer") ? o0["adultAnswer"] : undefined; const f0_v1 = ((v1: unknown): CollectedAnswer | undefined => { if (typeof v1 !== "object" || v1 === null || Array.isArray(v1)) return undefined; const o1 = v1 as Record<string, unknown>; const tag1 = Object.hasOwn(o1, "tag") ? o1.tag : undefined; if (tag1 === "NoAnswer") { if (Object.keys(o1).length !== 1) return undefined; return { tag: "NoAnswer" }; } if (tag1 === "Answered") { if (Object.keys(o1).length !== 2) return undefined; const a1_1_r0 = Object.hasOwn(o1, "listings") ? o1["listings"] : undefined; const a1_1_v0 = ((v2: unknown): PublicListing[] | undefined => { if (!Array.isArray(v2)) return undefined; const out2: PublicListing[] = new Array(v2.length); for (let i2 = 0; i2 < v2.length; i2++) { if (!(i2 in v2)) return undefined; const r2 = v2[i2]; const item2 = (r2 === "NatureWalk" || r2 === "ArtTour" || r2 === "HistoryTour") ? r2 : undefined; if (item2 === undefined) return undefined; out2[i2] = item2; } return out2; })(a1_1_r0); if (a1_1_v0 === undefined) return undefined; return { tag: "Answered", listings: a1_1_v0 }; } return undefined; })(f0_r1); if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "youngerAnswer") ? o0["youngerAnswer"] : undefined; const f0_v2 = ((v1: unknown): CollectedAnswer | undefined => { if (typeof v1 !== "object" || v1 === null || Array.isArray(v1)) return undefined; const o1 = v1 as Record<string, unknown>; const tag1 = Object.hasOwn(o1, "tag") ? o1.tag : undefined; if (tag1 === "NoAnswer") { if (Object.keys(o1).length !== 1) return undefined; return { tag: "NoAnswer" }; } if (tag1 === "Answered") { if (Object.keys(o1).length !== 2) return undefined; const a1_1_r0 = Object.hasOwn(o1, "listings") ? o1["listings"] : undefined; const a1_1_v0 = ((v2: unknown): PublicListing[] | undefined => { if (!Array.isArray(v2)) return undefined; const out2: PublicListing[] = new Array(v2.length); for (let i2 = 0; i2 < v2.length; i2++) { if (!(i2 in v2)) return undefined; const r2 = v2[i2]; const item2 = (r2 === "NatureWalk" || r2 === "ArtTour" || r2 === "HistoryTour") ? r2 : undefined; if (item2 === undefined) return undefined; out2[i2] = item2; } return out2; })(a1_1_r0); if (a1_1_v0 === undefined) return undefined; return { tag: "Answered", listings: a1_1_v0 }; } return undefined; })(f0_r2); if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "lastReplay") ? o0["lastReplay"] : undefined; const f0_v3 = (f0_r3 === "NoReplay" || f0_r3 === "ReplayedAnswer" || f0_r3 === "RefusedStaleAnswer") ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "requests") ? o0["requests"] : undefined; const f0_v4 = typeof f0_r4 === "number" && Number.isSafeInteger(f0_r4) ? f0_r4 + 0 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = Object.hasOwn(o0, "opportunities") ? o0["opportunities"] : undefined; const f0_v5 = typeof f0_r5 === "number" && Number.isSafeInteger(f0_r5) ? f0_r5 + 0 : undefined; if (f0_v5 === undefined) return undefined; return { catalog: f0_v0, adultAnswer: f0_v1, youngerAnswer: f0_v2, lastReplay: f0_v3, requests: f0_v4, opportunities: f0_v5 }; })(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): SoloConciergeJourney {
  //@ ensures inv(\result)
  return initial;
}

/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set). */
export function equal_soloConciergeJourney(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equal_soloConciergeJourney(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => Object.hasOwn(b, k) && equal_soloConciergeJourney((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
