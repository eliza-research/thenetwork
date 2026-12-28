// GENERATED from spec/engineAsks.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type ProbePhase as probeDispatch_ProbePhase, type ParticipantProbe as probeDispatch_ParticipantProbe, type ProbeTiming as probeDispatch_ProbeTiming, type ProbeAvailability as probeDispatch_ProbeAvailability, type ReplacementRoute as probeDispatch_ReplacementRoute, type NoAlternateRoute as probeDispatch_NoAlternateRoute, type PartnerBackfill as probeDispatch_PartnerBackfill, initial as probeDispatch_initial, probePending as probeDispatch_probePending, mayUsePriorIntent as probeDispatch_mayUsePriorIntent, canUsePriorIntent as probeDispatch_canUsePriorIntent, usePriorIntent as probeDispatch_usePriorIntent, turnReached as probeDispatch_turnReached, canOpenTurn as probeDispatch_canOpenTurn, openTurn as probeDispatch_openTurn, lawLaterTurnRequiresFirst as probeDispatch_lawLaterTurnRequiresFirst, needsProbeSend as probeDispatch_needsProbeSend, canRecordProbeSent as probeDispatch_canRecordProbeSent, recordProbeSent as probeDispatch_recordProbeSent, probeIsInvite as probeDispatch_probeIsInvite, questionHoldMs as probeDispatch_questionHoldMs, probeQuestionHoldUntil as probeDispatch_probeQuestionHoldUntil, probeTiming as probeDispatch_probeTiming, lawProbeWaitsForOpenQuestion as probeDispatch_lawProbeWaitsForOpenQuestion, probeAvailability as probeDispatch_probeAvailability, canMarkUnavailable as probeDispatch_canMarkUnavailable, markUnavailable as probeDispatch_markUnavailable, genericProbeResponseMs as probeDispatch_genericProbeResponseMs, shortProbeResponseMs as probeDispatch_shortProbeResponseMs, probeResponseMs as probeDispatch_probeResponseMs, lawASentProbeIsOpenForItsWholeWindow as probeDispatch_lawASentProbeIsOpenForItsWholeWindow, lawAGenericProbeIsStillOpenAfterOneDay as probeDispatch_lawAGenericProbeIsStillOpenAfterOneDay, lawALoveProbeOrTimeQuestionEndsAfterOneDay as probeDispatch_lawALoveProbeOrTimeQuestionEndsAfterOneDay, canRecordReply as probeDispatch_canRecordReply, recordReply as probeDispatch_recordReply, needsOtherTimes as probeDispatch_needsOtherTimes, shouldLookForOtherTimes as probeDispatch_shouldLookForOtherTimes, canOfferOtherTimes as probeDispatch_canOfferOtherTimes, offerOtherTimes as probeDispatch_offerOtherTimes, probeExpiryDeadline as probeDispatch_probeExpiryDeadline, probeExpired as probeDispatch_probeExpired, canExpireProbe as probeDispatch_canExpireProbe, expireProbe as probeDispatch_expireProbe, stepUnavailableNeverReopens as probeDispatch_stepUnavailableNeverReopens, sometimesAgreed as probeDispatch_sometimesAgreed, sometimesSettledNo as probeDispatch_sometimesSettledNo, probeThreadCurrent as probeDispatch_probeThreadCurrent, lawThreadedReplyNeedsCurrentQuestion as probeDispatch_lawThreadedReplyNeedsCurrentQuestion, lawPlainReplyKeepsExistingChecks as probeDispatch_lawPlainReplyKeepsExistingChecks, loveProbeReplyCurrent as probeDispatch_loveProbeReplyCurrent, lawLoveProbeNeedsAcceptance as probeDispatch_lawLoveProbeNeedsAcceptance, replacementRoute as probeDispatch_replacementRoute, mayTryAlternate as probeDispatch_mayTryAlternate, alternateAllowed as probeDispatch_alternateAllowed, groupMayRemainWithoutAlternate as probeDispatch_groupMayRemainWithoutAlternate, lawOneToOneClosesWithoutAlternate as probeDispatch_lawOneToOneClosesWithoutAlternate, lawRequiredParticipantCannotBeReplaced as probeDispatch_lawRequiredParticipantCannotBeReplaced, noAlternateRoute as probeDispatch_noAlternateRoute, lawPairClosesWithoutAlternate as probeDispatch_lawPairClosesWithoutAlternate, lawGroupBelowThreeCloses as probeDispatch_lawGroupBelowThreeCloses, replacementJudged as probeDispatch_replacementJudged, lawUnjudgedRosterNeverProbes as probeDispatch_lawUnjudgedRosterNeverProbes, canChangeRoster as probeDispatch_canChangeRoster, changeRoster as probeDispatch_changeRoster, stepARosterChangeVoidsEveryEarlierProbe as probeDispatch_stepARosterChangeVoidsEveryEarlierProbe, stepARosterChangeVoidsOrCarriesEveryEarlierYes as probeDispatch_stepARosterChangeVoidsOrCarriesEveryEarlierYes, stepOnlyARosterChangeMovesTheRoster as probeDispatch_stepOnlyARosterChangeMovesTheRoster, lawNoMemberWhoHeardTheEarlierRosterHasAgreedToTheNewOne as probeDispatch_lawNoMemberWhoHeardTheEarlierRosterHasAgreedToTheNewOne, lawARequesterYesCarriesOverToTheNewRoster as probeDispatch_lawARequesterYesCarriesOverToTheNewRoster, canJoinRoster as probeDispatch_canJoinRoster, joinRoster as probeDispatch_joinRoster, stepAnAlternateJoinsQueuedForTheCurrentRoster as probeDispatch_stepAnAlternateJoinsQueuedForTheCurrentRoster, sometimesAgreedAgainAfterARosterChange as probeDispatch_sometimesAgreedAgainAfterARosterChange, agreedToRoster as probeDispatch_agreedToRoster, lawAYesAboutAnEarlierRosterDoesNotCount as probeDispatch_lawAYesAboutAnEarlierRosterDoesNotCount, alwaysAnOpenTurnIsAboutTheCurrentRoster as probeDispatch_alwaysAnOpenTurnIsAboutTheCurrentRoster, alwaysAQueuedTurnHasNoProbe as probeDispatch_alwaysAQueuedTurnHasNoProbe, alwaysTheAnswerIsNotAheadOfTheRoster as probeDispatch_alwaysTheAnswerIsNotAheadOfTheRoster, queuedProbeCurrent as probeDispatch_queuedProbeCurrent, lawAnEarlierRosterProbeIsRefused as probeDispatch_lawAnEarlierRosterProbeIsRefused, groupBackfillKeepsYeses as probeDispatch_groupBackfillKeepsYeses, lawAnAlternateWhoChangesTheWordsIsSkipped as probeDispatch_lawAnAlternateWhoChangesTheWordsIsSkipped, lawAnyAlternateCanJoinBeforeAProbe as probeDispatch_lawAnyAlternateCanJoinBeforeAProbe, partnerPlanBackfill as probeDispatch_partnerPlanBackfill, lawTheAlternateWaitsForTheMemberAskedAgain as probeDispatch_lawTheAlternateWaitsForTheMemberAskedAgain, reviewProbePreviewCurrent as probeDispatch_reviewProbePreviewCurrent, lawProbePreviewRefusesAnOlderRevision as probeDispatch_lawProbePreviewRefusesAnOlderRevision, lawProbePreviewClosesAtTheDeadline as probeDispatch_lawProbePreviewClosesAtTheDeadline } from "./probeDispatch.ts";
import { type OpportunityPhase as opportunityLifecycle_OpportunityPhase, type OpportunityLifecycle as opportunityLifecycle_OpportunityLifecycle, type UnlinkedCancellation as opportunityLifecycle_UnlinkedCancellation } from "./opportunityLifecycle.ts";

/** Story: Ask for the information needed to find a match / An enabled run considers adults in a supported market (spec/engineAsks.md) */
export type QuestionPhase = "AwaitingOptions" | "PlanningQuestions" | "QuestionsPublished";
/** Story: Ask for the information needed to find a match / An enabled run considers adults in a supported market (spec/engineAsks.md) */
export interface AskRun { phase: QuestionPhase; counts: Record<string, number> }
/** Story: Ask for the information needed to find a match / Love finishes required questions before proposing optional ones (spec/engineAsks.md) */
export type LoveQuestionTrack = "RequiredQuestions" | "OptionalQuestions";

/** One variant per transition in the spec. */
export type Event =
  | { type: "setAvailability"; configured: boolean }
  | { type: "reserveQuestion"; memberId: string; adult: boolean; supportedMarket: boolean }
  | { type: "publishQuestions" };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/engineAsks.md","transitions":{"setAvailability":"Story: Ask for the information needed to find a match / An enabled run considers adults in a supported market","reserveQuestion":"Story: Ask for the information needed to find a match / An enabled run considers adults in a supported market","publishQuestions":"Story: Ask for the information needed to find a match / An enabled run considers adults in a supported market"},"guards":{"setAvailability":"Story: Ask for the information needed to find a match / An enabled run considers adults in a supported market","reserveQuestion":"Story: Ask for the information needed to find a match / An enabled run considers adults in a supported market","publishQuestions":"Story: Ask for the information needed to find a match / An enabled run considers adults in a supported market"},"schemas":{"QuestionPhase":"Story: Ask for the information needed to find a match / An enabled run considers adults in a supported market","AskRun":"Story: Ask for the information needed to find a match / An enabled run considers adults in a supported market","LoveQuestionTrack":"Story: Ask for the information needed to find a match / Love finishes required questions before proposing optional ones"}};

/** Story: Ask for the information needed to find a match / An enabled run considers adults in a supported market (spec/engineAsks.md) */
export const initial: AskRun = { phase: "AwaitingOptions", counts: mapNew_engineAsks<string, number>() };
/** Story: Ask for the information needed to find a match / Love finishes required questions before proposing optional ones (spec/engineAsks.md) */
export const requiredQuestionWaitMs: number = 604800000;
/** Story: Ask for the information needed to find a match / Love can offer a wider radius or ask about compatibility (spec/engineAsks.md) */
export const compatibilityWaitMs: number = 1814400000;
/** Story: Ask for the information needed to find a match / A queued question still belongs to the member's open turn (spec/engineAsks.md) */
export const engineQuestionDeliveryPrefix: string = "engine-question:";

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: AskRun): boolean {
  return true;
}

/** Story: Ask for the information needed to find a match / An enabled run considers adults in a supported market (spec/engineAsks.md) @throws {never} */
//@ pure
export function canSetAvailability(s: AskRun): boolean {
  return s.phase === "AwaitingOptions";
}

/** Story: Ask for the information needed to find a match / An enabled run considers adults in a supported market (spec/engineAsks.md) @throws {never} */
//@ pure
export function setAvailability(s: AskRun, configured: boolean): AskRun {
  //@ ensures (inv(s) && canSetAvailability(s)) ==> stepPublishedQuestionsStayClosed(s, \result)
  return { ...s, phase: configured ? "PlanningQuestions" : "QuestionsPublished" };
}

/** Story: Ask for the information needed to find a match / An enabled run considers adults in a supported market (spec/engineAsks.md) @throws {never} */
//@ pure
export function questionSubjectAllowed(s: AskRun, adult: boolean, supportedMarket: boolean): boolean {
  return s.phase === "PlanningQuestions" && adult && supportedMarket;
}

/** Story: Ask for the information needed to find a match / An enabled run considers adults in a supported market (spec/engineAsks.md) @throws {never} */
//@ pure
export function countReservedQuestions(s: AskRun, memberId: string): number {
  return lookup0_engineAsks(s.counts, memberId, 0);
}

/** Story: Ask for the information needed to find a match / An enabled run considers adults in a supported market (spec/engineAsks.md) @throws {never} */
//@ pure
export function canReserveQuestion(s: AskRun, memberId: string, adult: boolean, supportedMarket: boolean): boolean {
  return questionSubjectAllowed(s, adult, supportedMarket);
}

/** Story: Ask for the information needed to find a match / An enabled run considers adults in a supported market (spec/engineAsks.md) @throws {never} */
//@ pure
export function reserveQuestion(s: AskRun, memberId: string, adult: boolean, supportedMarket: boolean): AskRun {
  //@ ensures (inv(s) && canReserveQuestion(s, memberId, adult, supportedMarket)) ==> stepPublishedQuestionsStayClosed(s, \result)
  return { ...s, counts: mapPut_engineAsks(s.counts, memberId, exact_engineAsks(countReservedQuestions(s, memberId) + 1)) };
}

/** Story: Ask for the information needed to find a match / An enabled run considers adults in a supported market (spec/engineAsks.md) @throws {never} */
//@ pure
export function canPublishQuestions(s: AskRun): boolean {
  return s.phase === "PlanningQuestions";
}

/** Story: Ask for the information needed to find a match / An enabled run considers adults in a supported market (spec/engineAsks.md) @throws {never} */
//@ pure
export function publishQuestions(s: AskRun): AskRun {
  //@ ensures (inv(s) && canPublishQuestions(s)) ==> stepPublishedQuestionsStayClosed(s, \result)
  return { ...s, phase: "QuestionsPublished" };
}

/** Story: Ask for the information needed to find a match / An enabled run considers adults in a supported market (spec/engineAsks.md) @throws {never} */
//@ pure
export function countPublishedQuestions(s: AskRun, memberId: string): number {
  return s.phase === "QuestionsPublished" ? countReservedQuestions(s, memberId) : 0;
}

/** Story: Ask for the information needed to find a match / An enabled run considers adults in a supported market (spec/engineAsks.md) @throws {never} */
//@ pure
export function stepPublishedQuestionsStayClosed(before: AskRun, after: AskRun): boolean {
  return !(before.phase === "QuestionsPublished") || equal_engineAsks(after, before);
}

/** Story: Ask for the information needed to find a match / An enabled run considers adults in a supported market (spec/engineAsks.md) @throws {never} */
//@ pure
export function sometimesPublishesQuestions(s: AskRun): boolean {
  return s.phase === "QuestionsPublished" && countReservedQuestions(s, "a") > 0;
}

/** Story: Ask for the information needed to find a match / Love finishes required questions before proposing optional ones (spec/engineAsks.md) @throws {never} */
//@ pure
export function loveQuestionSubject(adult: boolean, optedIn: boolean, paused: boolean, held: boolean): boolean {
  return adult && optedIn && !paused && !held;
}

/** Story: Ask for the information needed to find a match / Love finishes required questions before proposing optional ones (spec/engineAsks.md) @throws {never} */
//@ pure
export function loveQuestionTrack(missingFields: boolean): LoveQuestionTrack {
  return missingFields ? "RequiredQuestions" : "OptionalQuestions";
}

/** Story: Ask for the information needed to find a match / Love finishes required questions before proposing optional ones (spec/engineAsks.md) @throws {never} */
//@ pure
export function requiredQuestionDue(elapsedMs: number, asked: number, cap: number): boolean {
  return elapsedMs >= requiredQuestionWaitMs && !(cap > 0 && asked >= cap);
}

/** Story: Ask for the information needed to find a match / Love can offer a wider radius or ask about compatibility (spec/engineAsks.md) @throws {never} */
//@ pure
export function wideningPoolEligible(wideningEnabled: boolean, degree: number, maximumDegree: number): boolean {
  return wideningEnabled && degree <= maximumDegree;
}

/** Story: Ask for the information needed to find a match / Love can offer a wider radius or ask about compatibility (spec/engineAsks.md) @throws {never} */
//@ pure
export function widerRadiusQuestion(radius: number, offeredRadius: number, alreadyAsked: boolean): boolean {
  return radius < offeredRadius && !alreadyAsked;
}

/** Story: Ask for the information needed to find a match / Love can offer a wider radius or ask about compatibility (spec/engineAsks.md) @throws {never} */
//@ pure
export function compatibilityQuestionDue(elapsedMs: number): boolean {
  return elapsedMs >= compatibilityWaitMs;
}

/** Story: Ask for the information needed to find a match / Love can offer a wider radius or ask about compatibility (spec/engineAsks.md) @throws {never} */
//@ pure
export function compatibilityTypeQuestionDue(typeEnabled: boolean, typeMissing: boolean, elapsedMs: number): boolean {
  return typeEnabled && typeMissing && compatibilityQuestionDue(elapsedMs);
}

/** Story: Ask for the information needed to find a match / Love can offer a wider radius or ask about compatibility (spec/engineAsks.md) @throws {never} */
//@ pure
export function lawTypeQuestionNeedsItsSwitch(typeMissing: boolean, elapsedMs: number): boolean {
  //@ ensures \result === true
  return !compatibilityTypeQuestionDue(false, typeMissing, elapsedMs);
}

/** Story: Ask for the information needed to find a match / Leave room for a date when more than one optional question is due (spec/engineAsks.md) @throws {never} */
//@ pure
export function loveOptionalQuestionAllowed(hasCandidate: boolean, available: number, planned: number): boolean {
  return !hasCandidate || (planned < available && (planned === 0 || exact_engineAsks(planned + 1) < available));
}

/** Story: Ask for the information needed to find a match / Leave room for a date when more than one optional question is due (spec/engineAsks.md) @throws {never} */
//@ pure
export function lawExtraQuestionLeavesDateRoom(available: number, planned: number): boolean {
  //@ ensures \result === true
  return !(planned > 0 && loveOptionalQuestionAllowed(true, available, planned)) || exact_engineAsks(planned + 1) < available;
}

/** Story: Ask for the information needed to find a match / A queued question still belongs to the member's open turn (spec/engineAsks.md) @throws {never} */
//@ pure
export function queuedEngineQuestionAllowed(exactQuestion: boolean, memberEligible: boolean, askedAt: number, now: number): boolean {
  return exactQuestion && memberEligible && askedAt >= 0 && askedAt <= now && exact_engineAsks(now - askedAt) < probeDispatch_questionHoldMs;
}

/** Story: Ask for the information needed to find a match / A queued question still belongs to the member's open turn (spec/engineAsks.md) @throws {never} */
//@ pure
export function lawEngineQuestionNeedsOpenTurn(memberEligible: boolean, askedAt: number, now: number): boolean {
  //@ ensures \result === true
  return !queuedEngineQuestionAllowed(false, memberEligible, askedAt, now);
}

function adapter_field_engineAsks(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: AskRun, event: Event): boolean {
  if (event.type === "setAvailability") return canSetAvailability(current);
  if (event.type === "reserveQuestion") return canReserveQuestion(current, event.memberId, event.adult, event.supportedMarket);
  if (event.type === "publishQuestions") return canPublishQuestions(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: AskRun, event: Event): AskRun {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "setAvailability") return canSetAvailability(current) ? setAvailability(current, event.configured) : current;
  if (event.type === "reserveQuestion") return canReserveQuestion(current, event.memberId, event.adult, event.supportedMarket) ? reserveQuestion(current, event.memberId, event.adult, event.supportedMarket) : current;
  if (event.type === "publishQuestions") return canPublishQuestions(current) ? publishQuestions(current) : current;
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
    if (type === "setAvailability") { const r0 = Object.hasOwn(raw, "configured") ? raw["configured"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "setAvailability", configured: p0 }; }
    if (type === "reserveQuestion") { const r0 = Object.hasOwn(raw, "memberId") ? raw["memberId"] : undefined; const p0 = typeof r0 === "string" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "adult") ? raw["adult"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "supportedMarket") ? raw["supportedMarket"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "reserveQuestion", memberId: p0, adult: p1, supportedMarket: p2 }; }
    if (type === "publishQuestions") return { type: "publishQuestions" };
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
export function parseState(x: unknown): AskRun | undefined {
  return adapter_state_engineAsks(x, false);
}

/** Decode state persisted by Vibestack 0.3.4 and earlier, where every string map key has one extra "$". @throws {never} */
//@ skip
export function parseLegacyState(x: unknown): AskRun | undefined {
  return adapter_state_engineAsks(x, true);
}

//@ skip
function adapter_state_engineAsks(x: unknown, legacyMapKeys: boolean): AskRun | undefined {
  try {
    const parse_AskRun = (v: unknown): AskRun | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 2) return undefined; const f0_r0 = adapter_field_engineAsks(o0, "phase"); const f0_v0 = (f0_r0 === "AwaitingOptions" || f0_r0 === "PlanningQuestions" || f0_r0 === "QuestionsPublished") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_engineAsks(o0, "counts"); const f0_v1 = ((v1: unknown): Record<string, number> | undefined => { if (typeof v1 !== "object" || v1 === null || Array.isArray(v1)) return undefined; const o1 = v1 as Record<string, unknown>; const out1: Record<string, number> = Object.create(null); if (Object.getPrototypeOf(o1) !== null && Object.getPrototypeOf(o1) !== Object.prototype) return undefined; for (const k1 of Reflect.ownKeys(o1)) { if (typeof k1 !== "string") return undefined; if (!(!legacyMapKeys || k1.startsWith("$"))) return undefined; const r1 = adapter_field_engineAsks(o1, k1); const item1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (item1 === undefined) return undefined; out1[legacyMapKeys ? k1.slice(1) : k1] = item1; } return out1 as Record<string, number>; })(f0_r1); if (f0_v1 === undefined) return undefined; return { phase: f0_v0, counts: f0_v1 }; };
    const parsed: AskRun | undefined = parse_AskRun(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): AskRun {
  //@ ensures inv(\result)
  return initial;
}

/** Decode versioned local storage or a state written by Vibestack 0.3.4 and earlier. @throws {never} */
//@ skip
export function parseStoredState(x: unknown): AskRun | undefined {
  try {
    return Array.isArray(x) && x.length === 2 && x[0] === "vibestack.state/1"
      ? parseState(x[1]) : parseLegacyState(x);
  } catch {
    return undefined;
  }
}

/** Record the format of string map keys in generated Machine storage. @throws {never} */
//@ skip
export function encodeStoredState(current: AskRun): string {
  return JSON.stringify(["vibestack.state/1", current]);
}

/** What a map holds for a key, or `otherwise` if it holds nothing for it. @throws {never} */
//@ pure
export function lookup0_engineAsks(m: Record<string, number>, k: string, otherwise: number): number {
  const key = k;
  return Object.hasOwn(m, key) ? (m[key] as number) : otherwise;
}

/** A prototype-free map holding the given entries, safe for any string key including `__proto__` and `constructor`. @throws {never} */
export function mapNew_engineAsks<K extends string | number, V>(entries?: readonly (readonly [K, V])[]): Record<K, V> {
  const m = Object.create(null) as Record<K, V>;
  if (entries) for (const [k, v] of entries) m[k] = v;
  return m;
}

/** Copy a map with one key set, keeping a null prototype so no key can touch `Object.prototype`. @throws {never} */
export function mapPut_engineAsks<K extends string | number, V>(m: Record<K, V>, k: NoInfer<K>, v: NoInfer<V>): Record<K, V> {
  const next = Object.assign(Object.create(null), m) as Record<K, V>;
  next[k] = v;
  return next;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_engineAsks(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}

/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set). @throws {never} */
export function equal_engineAsks(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equal_engineAsks(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => Object.hasOwn(b, k) && equal_engineAsks((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
