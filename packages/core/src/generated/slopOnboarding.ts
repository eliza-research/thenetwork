// GENERATED from spec/slopOnboarding.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Review the information used for dating / Age restrictions stop dating onboarding before a prompt (spec/slopOnboarding.md) */
export type PromptPhase = "AwaitingProfile" | "Withheld" | "ReadbackOffered" | "QuestionSearch" | "ReadbackReady" | "QuestionReady" | "NoQuestion";
/** Story: Review the information used for dating / Age restrictions stop dating onboarding before a prompt (spec/slopOnboarding.md) */
export interface PromptRun { phase: PromptPhase; reason: string }
/** Story: Review the information used for dating / Ask the first missing field that can still be requested (spec/slopOnboarding.md) */
export interface QuestionFacts { ageMissing: boolean; genderMissing: boolean; seeksMissing: boolean; orientationStated: boolean; ageRangeMissing: boolean; distanceMissing: boolean; locationMissing: boolean; unknownZip: boolean; transOpennessMissing: boolean; shownToMissing: boolean; dealbreakersMissing: boolean; goalMissing: boolean; interestsMissing: boolean; activitiesMissing: boolean; freeMissing: boolean }

/** One variant per transition in the spec. */
export type Event =
  | { type: "routeProfile"; restricted: boolean; hardComplete: boolean; confirmed: boolean; skipped: boolean; belowAskCap: boolean }
  | { type: "resolveReadback"; textAvailable: boolean }
  | { type: "chooseQuestion"; facts: QuestionFacts; unavailable: string[] };

/** Story: Review the information used for dating / Age restrictions stop dating onboarding before a prompt (spec/slopOnboarding.md) */
export const initial: PromptRun = { phase: "AwaitingProfile", reason: "" };
/** Story: Review the information used for dating / Age restrictions stop dating onboarding before a prompt (spec/slopOnboarding.md) */
export const readbackReason: string = "slop_readback";

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: PromptRun): boolean {
  return alwaysReadyHasReason(current);
}

/** Story: Review the information used for dating / Keep a match preference separate from self-description (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function slopSelfShorthandAllowed(namesTarget: boolean, startsRange: boolean): boolean {
  return !(namesTarget || startsRange);
}

/** Story: Review the information used for dating / Keep a match preference separate from self-description (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function lawSlopTargetShorthandDoesNotDescribeMember(startsRange: boolean): boolean {
  //@ ensures \result === true
  return !slopSelfShorthandAllowed(true, startsRange);
}

/** Story: Review the information used for dating / Keep a match preference separate from self-description (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function lawSlopRangeDoesNotSetOwnAge(namesTarget: boolean): boolean {
  //@ ensures \result === true
  return !slopSelfShorthandAllowed(namesTarget, true);
}

/** Story: Review the information used for dating / Read a spelled distance as the same numeric preference (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function slopRadiusContextAllowed(askedDistance: boolean, distanceContext: boolean, exerciseContext: boolean, bareDigitRadius: boolean): boolean {
  return askedDistance || (distanceContext && !exerciseContext) || bareDigitRadius;
}

/** Story: Review the information used for dating / Read a spelled distance as the same numeric preference (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function slopRadiusMilesInBounds(miles: number): boolean {
  return miles >= 1 && miles <= 200;
}

/** Story: Review the information used for dating / Read a spelled distance as the same numeric preference (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function lawSlopExerciseDistanceNeedsAQueryOrBareRadius(distanceContext: boolean): boolean {
  //@ ensures \result === true
  return !slopRadiusContextAllowed(false, distanceContext, true, false);
}

/** Story: Review the information used for dating / Read a spelled distance as the same numeric preference (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function lawSlopRadiusRejectsMilesOutsideBounds(miles: number): boolean {
  //@ ensures \result === true
  return !(miles < 1 || miles > 200) || !slopRadiusMilesInBounds(miles);
}

/** Story: Review the information used for dating / Read a spelled distance as the same numeric preference (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function lawSlopRadiusIncludesBoundaries(upper: boolean): boolean {
  //@ ensures \result === true
  return slopRadiusMilesInBounds(upper ? 200 : 1);
}

/** Story: Review the information used for dating / Use a clear home area and ask again for an incomplete ZIP (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function slopHomeSpellingAllowed(explicitHome: boolean, letters: number, matches: number): boolean {
  return matches === 1 && letters >= (explicitHome ? 4 : 5);
}

/** Story: Review the information used for dating / Use a clear home area and ask again for an incomplete ZIP (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function slopHomeZipNeedsClarification(locationRead: boolean, recognized: boolean): boolean {
  return locationRead && !recognized;
}

/** Story: Review the information used for dating / Use a clear home area and ask again for an incomplete ZIP (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function lawAmbiguousHomeSpellingIsRefused(explicitHome: boolean, letters: number, matches: number): boolean {
  //@ ensures \result === true
  return !(matches !== 1) || !slopHomeSpellingAllowed(explicitHome, letters, matches);
}

/** Story: Review the information used for dating / Use a clear home area and ask again for an incomplete ZIP (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function lawKnownHomeNeedsNoZipClarification(locationRead: boolean): boolean {
  //@ ensures \result === true
  return !slopHomeZipNeedsClarification(locationRead, true);
}

/** Story: Review the information used for dating / Age restrictions stop dating onboarding before a prompt (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function canRouteProfile(p: PromptRun): boolean {
  return p.phase === "AwaitingProfile";
}

/** Story: Review the information used for dating / Age restrictions stop dating onboarding before a prompt (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function readbackEligible(hardComplete: boolean, confirmed: boolean, skipped: boolean, belowAskCap: boolean): boolean {
  return hardComplete && !confirmed && !skipped && belowAskCap;
}

/** Story: Review the information used for dating / Age restrictions stop dating onboarding before a prompt (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function routeProfile(p: PromptRun, restricted: boolean, hardComplete: boolean, confirmed: boolean, skipped: boolean, belowAskCap: boolean): PromptRun {
  //@ ensures (inv(p) && canRouteProfile(p)) ==> alwaysReadyHasReason(\result)
  //@ ensures (inv(p) && canRouteProfile(p)) ==> stepRestrictedStaysWithheld(p, \result)
  return { ...p, phase: restricted ? "Withheld" : (readbackEligible(hardComplete, confirmed, skipped, belowAskCap) ? "ReadbackOffered" : "QuestionSearch") };
}

/** Story: Review the information used for dating / Age restrictions stop dating onboarding before a prompt (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function canResolveReadback(p: PromptRun): boolean {
  return p.phase === "ReadbackOffered";
}

/** Story: Review the information used for dating / Age restrictions stop dating onboarding before a prompt (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function resolveReadback(p: PromptRun, textAvailable: boolean): PromptRun {
  //@ ensures (inv(p) && canResolveReadback(p)) ==> alwaysReadyHasReason(\result)
  //@ ensures (inv(p) && canResolveReadback(p)) ==> stepRestrictedStaysWithheld(p, \result)
  return textAvailable ? ({ phase: "ReadbackReady", reason: readbackReason } as PromptRun) : ({ ...p, phase: "QuestionSearch" } as PromptRun);
}

/** Story: Review the information used for dating / Ask the first missing field that can still be requested (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function nextQuestionReason(facts: QuestionFacts, unavailable: string[]): string {
  return facts.ageMissing && !unavailable.includes("slop_age") ? "slop_age" : (facts.genderMissing && facts.seeksMissing && !unavailable.includes("slop_orientation") ? "slop_orientation" : (facts.seeksMissing && !unavailable.includes("slop_seeks") ? "slop_seeks" : (facts.seeksMissing && facts.orientationStated && !unavailable.includes("slop_seeks_genders") ? "slop_seeks_genders" : (facts.genderMissing && !unavailable.includes("slop_gender") ? "slop_gender" : (facts.ageRangeMissing && !unavailable.includes("slop_age_range") ? "slop_age_range" : (facts.distanceMissing && !unavailable.includes("slop_distance") ? "slop_distance" : (facts.locationMissing && facts.unknownZip && !unavailable.includes("slop_zip") ? "slop_zip" : (facts.locationMissing && !unavailable.includes("slop_location") ? "slop_location" : (facts.transOpennessMissing && !unavailable.includes("slop_trans_openness") ? "slop_trans_openness" : (facts.shownToMissing && !unavailable.includes("slop_shown_to") ? "slop_shown_to" : (facts.dealbreakersMissing && facts.goalMissing && !unavailable.includes("slop_basics") ? "slop_basics" : (facts.goalMissing && !unavailable.includes("slop_goal") ? "slop_goal" : (facts.interestsMissing && !unavailable.includes("slop_interests") ? "slop_interests" : (facts.activitiesMissing && !unavailable.includes("slop_activities") ? "slop_activities" : (facts.freeMissing && !unavailable.includes("slop_free") ? "slop_free" : "")))))))))))))));
}

/** Story: Review the information used for dating / Ask the first missing field that can still be requested (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function canChooseQuestion(p: PromptRun): boolean {
  return p.phase === "QuestionSearch";
}

/** Story: Review the information used for dating / Ask the first missing field that can still be requested (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function chooseQuestion(p: PromptRun, facts: QuestionFacts, unavailable: string[]): PromptRun {
  //@ ensures (inv(p) && canChooseQuestion(p)) ==> alwaysReadyHasReason(\result)
  //@ ensures (inv(p) && canChooseQuestion(p)) ==> stepRestrictedStaysWithheld(p, \result)
  const local_0 = nextQuestionReason(facts, unavailable);
  return { phase: local_0 === "" ? "NoQuestion" : "QuestionReady", reason: local_0 };
}

/** Story: Review the information used for dating / Ask the first missing field that can still be requested (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function alwaysReadyHasReason(p: PromptRun): boolean {
  return (p.phase === "ReadbackReady" || p.phase === "QuestionReady") === (p.reason !== "");
}

/** Story: Review the information used for dating / Ask the first missing field that can still be requested (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function stepRestrictedStaysWithheld(before: PromptRun, after: PromptRun): boolean {
  return !(before.phase === "Withheld") || after.phase === "Withheld";
}

/** Story: Review the information used for dating / Ask the first missing field that can still be requested (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function lawStatedLabelIsAskedPlainlyNotDefaulted(facts: QuestionFacts): boolean {
  //@ ensures \result === true
  return !(facts.seeksMissing && facts.orientationStated && !facts.ageMissing && !facts.genderMissing) || nextQuestionReason(facts, (["slop_seeks"] as string[])) === "slop_seeks_genders";
}

/** Story: Review the information used for dating / Ask the first missing field that can still be requested (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function sometimesReadback(p: PromptRun): boolean {
  return p.phase === "ReadbackReady";
}

/** Story: Review the information used for dating / Ask the first missing field that can still be requested (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function sometimesQuestion(p: PromptRun): boolean {
  return p.phase === "QuestionReady";
}

/** Story: Review the information used for dating / A correction needs another confirmation (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function confirmationAfterAnswer(changed: boolean, affirmative: boolean, restricted: boolean): boolean {
  return !changed && affirmative && !restricted;
}

/** Story: Review the information used for dating / A correction needs another confirmation (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function countAfterPrompt(previous: number): number {
  return exact_slopOnboarding(previous + 1);
}

/** Story: Review the information used for dating / A correction needs another confirmation (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function lawCorrectionNeedsConfirmation(affirmative: boolean, restricted: boolean): boolean {
  //@ ensures \result === true
  return !confirmationAfterAnswer(true, affirmative, restricted);
}

/** Story: Review the information used for dating / Only a plain yes confirms the read-back (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function readbackAffirmed(answeredYes: boolean, answeredNo: boolean, qualified: boolean, bareAffirmation: boolean): boolean {
  return !qualified && !answeredNo && (answeredYes || bareAffirmation);
}

/** Story: Review the information used for dating / Only a plain yes confirms the read-back (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function lawQualifiedReadbackAnswerNeverConfirms(changed: boolean, answeredYes: boolean, answeredNo: boolean, bareAffirmation: boolean, restricted: boolean): boolean {
  //@ ensures \result === true
  return !confirmationAfterAnswer(changed, readbackAffirmed(answeredYes, answeredNo, true, bareAffirmation), restricted);
}

/** Story: Review the information used for dating / Only a plain yes confirms the read-back (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function lawRefusedReadbackNeverConfirms(changed: boolean, answeredYes: boolean, qualified: boolean, bareAffirmation: boolean, restricted: boolean): boolean {
  //@ ensures \result === true
  return !confirmationAfterAnswer(changed, readbackAffirmed(answeredYes, true, qualified, bareAffirmation), restricted);
}

/** Story: Review the information used for dating / Only a plain yes confirms the read-back (spec/slopOnboarding.md) @throws {never} */
//@ pure
export function lawPlainYesConfirmsUnchangedReadback(answeredNo: boolean, restricted: boolean): boolean {
  //@ ensures \result === true
  return confirmationAfterAnswer(false, readbackAffirmed(true, answeredNo, false, false), restricted) === (!answeredNo && !restricted);
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: PromptRun, event: Event): boolean {
  if (event.type === "routeProfile") return canRouteProfile(current);
  if (event.type === "resolveReadback") return canResolveReadback(current);
  if (event.type === "chooseQuestion") return canChooseQuestion(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: PromptRun, event: Event): PromptRun {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "routeProfile") return canRouteProfile(current) ? routeProfile(current, event.restricted, event.hardComplete, event.confirmed, event.skipped, event.belowAskCap) : current;
  if (event.type === "resolveReadback") return canResolveReadback(current) ? resolveReadback(current, event.textAvailable) : current;
  if (event.type === "chooseQuestion") return canChooseQuestion(current) ? chooseQuestion(current, event.facts, event.unavailable) : current;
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
    const parse_QuestionFacts = (v: unknown): QuestionFacts | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const f0_r0 = Object.hasOwn(o0, "ageMissing") ? o0["ageMissing"] : undefined; const f0_v0 = typeof f0_r0 === "boolean" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "genderMissing") ? o0["genderMissing"] : undefined; const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "seeksMissing") ? o0["seeksMissing"] : undefined; const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "orientationStated") ? o0["orientationStated"] : undefined; const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "ageRangeMissing") ? o0["ageRangeMissing"] : undefined; const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = Object.hasOwn(o0, "distanceMissing") ? o0["distanceMissing"] : undefined; const f0_v5 = typeof f0_r5 === "boolean" ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = Object.hasOwn(o0, "locationMissing") ? o0["locationMissing"] : undefined; const f0_v6 = typeof f0_r6 === "boolean" ? f0_r6 : undefined; if (f0_v6 === undefined) return undefined; const f0_r7 = Object.hasOwn(o0, "unknownZip") ? o0["unknownZip"] : undefined; const f0_v7 = typeof f0_r7 === "boolean" ? f0_r7 : undefined; if (f0_v7 === undefined) return undefined; const f0_r8 = Object.hasOwn(o0, "transOpennessMissing") ? o0["transOpennessMissing"] : undefined; const f0_v8 = typeof f0_r8 === "boolean" ? f0_r8 : undefined; if (f0_v8 === undefined) return undefined; const f0_r9 = Object.hasOwn(o0, "shownToMissing") ? o0["shownToMissing"] : undefined; const f0_v9 = typeof f0_r9 === "boolean" ? f0_r9 : undefined; if (f0_v9 === undefined) return undefined; const f0_r10 = Object.hasOwn(o0, "dealbreakersMissing") ? o0["dealbreakersMissing"] : undefined; const f0_v10 = typeof f0_r10 === "boolean" ? f0_r10 : undefined; if (f0_v10 === undefined) return undefined; const f0_r11 = Object.hasOwn(o0, "goalMissing") ? o0["goalMissing"] : undefined; const f0_v11 = typeof f0_r11 === "boolean" ? f0_r11 : undefined; if (f0_v11 === undefined) return undefined; const f0_r12 = Object.hasOwn(o0, "interestsMissing") ? o0["interestsMissing"] : undefined; const f0_v12 = typeof f0_r12 === "boolean" ? f0_r12 : undefined; if (f0_v12 === undefined) return undefined; const f0_r13 = Object.hasOwn(o0, "activitiesMissing") ? o0["activitiesMissing"] : undefined; const f0_v13 = typeof f0_r13 === "boolean" ? f0_r13 : undefined; if (f0_v13 === undefined) return undefined; const f0_r14 = Object.hasOwn(o0, "freeMissing") ? o0["freeMissing"] : undefined; const f0_v14 = typeof f0_r14 === "boolean" ? f0_r14 : undefined; if (f0_v14 === undefined) return undefined; return { ageMissing: f0_v0, genderMissing: f0_v1, seeksMissing: f0_v2, orientationStated: f0_v3, ageRangeMissing: f0_v4, distanceMissing: f0_v5, locationMissing: f0_v6, unknownZip: f0_v7, transOpennessMissing: f0_v8, shownToMissing: f0_v9, dealbreakersMissing: f0_v10, goalMissing: f0_v11, interestsMissing: f0_v12, activitiesMissing: f0_v13, freeMissing: f0_v14 }; };
    if (type === "routeProfile") { const r0 = Object.hasOwn(raw, "restricted") ? raw["restricted"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "hardComplete") ? raw["hardComplete"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "confirmed") ? raw["confirmed"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "skipped") ? raw["skipped"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; const r4 = Object.hasOwn(raw, "belowAskCap") ? raw["belowAskCap"] : undefined; const p4 = typeof r4 === "boolean" ? r4 : undefined; if (p4 === undefined) return undefined; return { type: "routeProfile", restricted: p0, hardComplete: p1, confirmed: p2, skipped: p3, belowAskCap: p4 }; }
    if (type === "resolveReadback") { const r0 = Object.hasOwn(raw, "textAvailable") ? raw["textAvailable"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "resolveReadback", textAvailable: p0 }; }
    if (type === "chooseQuestion") { const r0 = Object.hasOwn(raw, "facts") ? raw["facts"] : undefined; const p0 = parse_QuestionFacts(r0); if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "unavailable") ? raw["unavailable"] : undefined; const p1 = ((v0: unknown): string[] | undefined => { if (!Array.isArray(v0)) return undefined; const out0: string[] = new Array(v0.length); for (let i0 = 0; i0 < v0.length; i0++) { if (!(i0 in v0)) return undefined; const r0 = v0[i0]; const item0 = typeof r0 === "string" ? r0 : undefined; if (item0 === undefined) return undefined; out0[i0] = item0; } return out0; })(r1); if (p1 === undefined) return undefined; return { type: "chooseQuestion", facts: p0, unavailable: p1 }; }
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
export function parseState(x: unknown): PromptRun | undefined {
  try {
    const parse_PromptRun = (v: unknown): PromptRun | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Object.keys(o0).length !== 2) return undefined; const f0_r0 = Object.hasOwn(o0, "phase") ? o0["phase"] : undefined; const f0_v0 = (f0_r0 === "AwaitingProfile" || f0_r0 === "Withheld" || f0_r0 === "ReadbackOffered" || f0_r0 === "QuestionSearch" || f0_r0 === "ReadbackReady" || f0_r0 === "QuestionReady" || f0_r0 === "NoQuestion") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "reason") ? o0["reason"] : undefined; const f0_v1 = typeof f0_r1 === "string" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; return { phase: f0_v0, reason: f0_v1 }; };
    const parsed: PromptRun | undefined = parse_PromptRun(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): PromptRun {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_slopOnboarding(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError(`an integer result is ${n}, beyond 2^53, where TypeScript cannot hold it exactly`);
  return n === 0 ? 0 : n;
}
