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

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/soloConciergeJourney.md","transitions":{"publishCatalog":"Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member","askForIdeas":"Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member","retryIdeas":"Story: Get current public ideas without involving other members / An exact retry must still have the same answer"},"guards":{"publishCatalog":"Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member","askForIdeas":"Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member","retryIdeas":"Story: Get current public ideas without involving other members / An exact retry must still have the same answer"},"schemas":{"PublishedCatalog":"Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member","Audience":"Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member","PublicListing":"Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member","CollectedAnswer":"Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member","ConciergeReplay":"Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member","ConciergeEffect":"Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member","SoloConciergeJourney":"Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member","ConciergeStep":"Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member"}};

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) */
export const initial: SoloConciergeJourney = { catalog: "NoPublishedEvents", adultAnswer: ({ tag: "NoAnswer" } as CollectedAnswer), youngerAnswer: ({ tag: "NoAnswer" } as CollectedAnswer), lastReplay: "NoReplay", requests: 0, opportunities: 0 };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: SoloConciergeJourney): boolean {
  return alwaysSoloDoesNotRecruit(current) && alwaysTheYoungerMemberOnlyReceivesAllAges(current);
}

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) @throws {never} */
//@ pure
export function eligibleListings(catalog: PublishedCatalog, who: Audience): PublicListing[] {
  return catalog === "NoPublishedEvents" ? ([] as PublicListing[]) : (who === "YoungerMember" ? (["NatureWalk"] as PublicListing[]) : (catalog === "FullCatalog" ? (["NatureWalk", "ArtTour", "HistoryTour"] as PublicListing[]) : (["NatureWalk", "HistoryTour"] as PublicListing[])));
}

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) @throws {never} */
//@ pure
export function hasAnswer(a: CollectedAnswer): boolean {
  return a.tag === "NoAnswer" ? false : true;
}

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) @throws {never} */
//@ pure
export function answerListsAre(a: CollectedAnswer, listings: PublicListing[]): boolean {
  return a.tag === "Answered" ? equal_soloConciergeJourney(a.listings, listings) : false;
}

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) @throws {never} */
//@ pure
export function answerFor(s: SoloConciergeJourney, who: Audience): CollectedAnswer {
  return who === "AdultMember" ? s.adultAnswer : s.youngerAnswer;
}

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) @throws {never} */
//@ pure
export function canPublishCatalog(s: SoloConciergeJourney, catalog: PublishedCatalog): boolean {
  return true;
}

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) @throws {never} */
//@ pure
export function publishCatalog(s: SoloConciergeJourney, catalog: PublishedCatalog): ConciergeStep {
  //@ ensures (inv(s) && canPublishCatalog(s, catalog)) ==> alwaysSoloDoesNotRecruit(\result.state)
  //@ ensures (inv(s) && canPublishCatalog(s, catalog)) ==> alwaysTheYoungerMemberOnlyReceivesAllAges(\result.state)
  return { state: ({ ...s, catalog: catalog } as SoloConciergeJourney), out: ([] as ConciergeEffect[]) };
}

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) @throws {never} */
//@ pure
export function canAskForIdeas(s: SoloConciergeJourney, who: Audience): boolean {
  return true;
}

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) @throws {never} */
//@ pure
export function askForIdeas(s: SoloConciergeJourney, who: Audience): ConciergeStep {
  //@ ensures (inv(s) && canAskForIdeas(s, who)) ==> alwaysSoloDoesNotRecruit(\result.state)
  //@ ensures (inv(s) && canAskForIdeas(s, who)) ==> alwaysTheYoungerMemberOnlyReceivesAllAges(\result.state)
  const local_0 = eligibleListings(s.catalog, who);
  const local_1: CollectedAnswer = ({ tag: "Answered", listings: local_0 } as CollectedAnswer);
  return { state: who === "AdultMember" ? ({ ...s, adultAnswer: local_1 } as SoloConciergeJourney) : ({ ...s, youngerAnswer: local_1 } as SoloConciergeJourney), out: ([local_0.length === 0 ? ({ tag: "NoFittingEvent" } as ConciergeEffect) : ({ tag: "Recommendations", listings: local_0 } as ConciergeEffect)] as ConciergeEffect[]) };
}

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) @throws {never} */
//@ pure
export function alwaysSoloDoesNotRecruit(s: SoloConciergeJourney): boolean {
  return s.requests === 0 && s.opportunities === 0;
}

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) @throws {never} */
//@ pure
export function alwaysTheYoungerMemberOnlyReceivesAllAges(s: SoloConciergeJourney): boolean {
  return !hasAnswer(s.youngerAnswer) || answerListsAre(s.youngerAnswer, ([] as PublicListing[])) || answerListsAre(s.youngerAnswer, (["NatureWalk"] as PublicListing[]));
}

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) @throws {never} */
//@ pure
export function sometimesRecommendsThreeEventsToTheAdult(s: SoloConciergeJourney): boolean {
  return answerListsAre(s.adultAnswer, (["NatureWalk", "ArtTour", "HistoryTour"] as PublicListing[]));
}

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) @throws {never} */
//@ pure
export function sometimesRecommendsAnAllAgesEvent(s: SoloConciergeJourney): boolean {
  return answerListsAre(s.youngerAnswer, (["NatureWalk"] as PublicListing[]));
}

/** Story: Get current public ideas without involving other members / Rank public events and collect the result for the requesting member (spec/soloConciergeJourney.md) @throws {never} */
//@ pure
export function sometimesReportsNoFittingEvents(s: SoloConciergeJourney): boolean {
  return answerListsAre(s.adultAnswer, ([] as PublicListing[]));
}

/** Story: Get current public ideas without involving other members / An exact retry must still have the same answer (spec/soloConciergeJourney.md) @throws {never} */
//@ pure
export function canRetryIdeas(s: SoloConciergeJourney, who: Audience): boolean {
  return hasAnswer(answerFor(s, who));
}

/** Story: Get current public ideas without involving other members / An exact retry must still have the same answer (spec/soloConciergeJourney.md) @throws {never} */
//@ pure
export function retryIdeas(s: SoloConciergeJourney, who: Audience): ConciergeStep {
  //@ ensures (inv(s) && canRetryIdeas(s, who)) ==> alwaysSoloDoesNotRecruit(\result.state)
  //@ ensures (inv(s) && canRetryIdeas(s, who)) ==> alwaysTheYoungerMemberOnlyReceivesAllAges(\result.state)
  const local_2: CollectedAnswer = answerFor(s, who);
  const local_3 = answerListsAre(local_2, eligibleListings(s.catalog, who));
  const local_4: ConciergeReplay = soloConcierge_soloReplyReplayAllowed(hasAnswer(local_2), local_3) ? "ReplayedAnswer" : "RefusedStaleAnswer";
  return { state: ({ ...s, lastReplay: local_4 } as SoloConciergeJourney), out: ([({ tag: "ReplayObserved", result: local_4 } as ConciergeEffect)] as ConciergeEffect[]) };
}

/** Story: Get current public ideas without involving other members / An exact retry must still have the same answer (spec/soloConciergeJourney.md) @throws {never} */
//@ pure
export function sometimesReplaysACurrentAnswer(s: SoloConciergeJourney): boolean {
  return s.lastReplay === "ReplayedAnswer";
}

/** Story: Get current public ideas without involving other members / An exact retry must still have the same answer (spec/soloConciergeJourney.md) @throws {never} */
//@ pure
export function sometimesRefusesAStaleAnswer(s: SoloConciergeJourney): boolean {
  return s.lastReplay === "RefusedStaleAnswer";
}

function adapter_field_soloConciergeJourney(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: SoloConciergeJourney, event: Event): boolean {
  if (event.type === "publishCatalog") return canPublishCatalog(current, event.catalog);
  if (event.type === "askForIdeas") return canAskForIdeas(current, event.who);
  if (event.type === "retryIdeas") return canRetryIdeas(current, event.who);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged; the result holds the state and what the event output. @throws {never} */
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
 * with exactly the fields the event has, so nothing the caller keeps can change it afterwards. @throws {never}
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
 * have exactly the state's shape (no other fields, whole numbers within their declared bounds, sets that hold nothing
 * twice, prototype-free maps) and satisfy every `always` rule. The result is a fresh copy, so nothing the caller
 * keeps can change it afterwards. @throws {never}
 */
//@ skip
export function parseState(x: unknown): SoloConciergeJourney | undefined {
  try {
    const parse_CollectedAnswer = (v: unknown): CollectedAnswer | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const tag0 = adapter_field_soloConciergeJourney(o0, "tag"); if (tag0 === "NoAnswer") { if (Reflect.ownKeys(o0).length !== 1) return undefined; return { tag: "NoAnswer" }; } if (tag0 === "Answered") { if (Reflect.ownKeys(o0).length !== 2) return undefined; const a0_1_r0 = adapter_field_soloConciergeJourney(o0, "listings"); const a0_1_v0 = ((v1: unknown): PublicListing[] | undefined => { if (!Array.isArray(v1)) return undefined; const out1: PublicListing[] = new Array(v1.length); for (let i1 = 0; i1 < v1.length; i1++) { const r1 = adapter_field_soloConciergeJourney(v1, i1); const item1 = (r1 === "NatureWalk" || r1 === "ArtTour" || r1 === "HistoryTour") ? r1 : undefined; if (item1 === undefined) return undefined; out1[i1] = item1; } return out1; })(a0_1_r0); if (a0_1_v0 === undefined) return undefined; return { tag: "Answered", listings: a0_1_v0 }; } return undefined; };
    const parse_SoloConciergeJourney = (v: unknown): SoloConciergeJourney | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 6) return undefined; const f0_r0 = adapter_field_soloConciergeJourney(o0, "catalog"); const f0_v0 = (f0_r0 === "NoPublishedEvents" || f0_r0 === "FullCatalog" || f0_r0 === "ReducedCatalog") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_soloConciergeJourney(o0, "adultAnswer"); const f0_v1 = parse_CollectedAnswer(f0_r1); if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_soloConciergeJourney(o0, "youngerAnswer"); const f0_v2 = parse_CollectedAnswer(f0_r2); if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_soloConciergeJourney(o0, "lastReplay"); const f0_v3 = (f0_r3 === "NoReplay" || f0_r3 === "ReplayedAnswer" || f0_r3 === "RefusedStaleAnswer") ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_soloConciergeJourney(o0, "requests"); const f0_v4 = typeof f0_r4 === "number" && Number.isSafeInteger(f0_r4) ? f0_r4 + 0 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_soloConciergeJourney(o0, "opportunities"); const f0_v5 = typeof f0_r5 === "number" && Number.isSafeInteger(f0_r5) ? f0_r5 + 0 : undefined; if (f0_v5 === undefined) return undefined; return { catalog: f0_v0, adultAnswer: f0_v1, youngerAnswer: f0_v2, lastReplay: f0_v3, requests: f0_v4, opportunities: f0_v5 }; };
    const parsed: SoloConciergeJourney | undefined = parse_SoloConciergeJourney(x);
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

/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set). @throws {never} */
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
