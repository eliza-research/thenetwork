// GENERATED from spec/sharedContext.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Let my agent read the safe context for my current account / Only the canonical member of the requested app can receive context (spec/sharedContext.md) */
export type ContextPhase = "CheckingAccount" | "CheckingMembership" | "CheckingMember" | "CheckingLabels" | "CheckingFacets" | "ContextReady" | "Withheld";
/** Story: Let my agent read the safe context for my current account / Only the canonical member of the requested app can receive context (spec/sharedContext.md) */
export interface SharedContext { phase: ContextPhase }
/** Story: Let my agent read the safe context for my current account / Only the canonical member of the requested app can receive context (spec/sharedContext.md) */
export type ContextMode = "ModeOpen" | "ModeBusy" | "ModeTraveling" | "ModePaused" | "ModeUnavailable";
/** Story: Let my agent read the safe context for my current account / Active item summaries are distinct (spec/sharedContext.md) */
export type ContextItemLabel = "ItemLabelName" | "ItemLabelNameAndDay" | "ItemLabelLeftOut";
/** Story: Let my agent read the safe context for my current account / A member whose context is unavailable still gets an answer (spec/sharedContext.md) */
export type OpenTurnAnswer = "AnswerOpen" | "AnswerUnavailable";

/** One variant per transition in the spec. */
export type Event =
  | { type: "checkAccount"; canReadAccount: boolean }
  | { type: "checkMembership"; exactMember: boolean }
  | { type: "checkMember"; memberAndModeExist: boolean }
  | { type: "checkLabels"; labelsSafe: boolean }
  | { type: "checkFacets"; facetCount: number; oversized: boolean };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/sharedContext.md","transitions":{"checkAccount":"Story: Let my agent read the safe context for my current account / Only the canonical member of the requested app can receive context","checkMembership":"Story: Let my agent read the safe context for my current account / Only the canonical member of the requested app can receive context","checkMember":"Story: Let my agent read the safe context for my current account / Only the canonical member of the requested app can receive context","checkLabels":"Story: Let my agent read the safe context for my current account / Check the public labels and each confirmed shareable fact","checkFacets":"Story: Let my agent read the safe context for my current account / Check the public labels and each confirmed shareable fact"},"guards":{"checkAccount":"Story: Let my agent read the safe context for my current account / Only the canonical member of the requested app can receive context","checkMembership":"Story: Let my agent read the safe context for my current account / Only the canonical member of the requested app can receive context","checkMember":"Story: Let my agent read the safe context for my current account / Only the canonical member of the requested app can receive context","checkLabels":"Story: Let my agent read the safe context for my current account / Check the public labels and each confirmed shareable fact","checkFacets":"Story: Let my agent read the safe context for my current account / Check the public labels and each confirmed shareable fact"},"schemas":{"ContextPhase":"Story: Let my agent read the safe context for my current account / Only the canonical member of the requested app can receive context","SharedContext":"Story: Let my agent read the safe context for my current account / Only the canonical member of the requested app can receive context","ContextMode":"Story: Let my agent read the safe context for my current account / Only the canonical member of the requested app can receive context","ContextItemLabel":"Story: Let my agent read the safe context for my current account / Active item summaries are distinct","OpenTurnAnswer":"Story: Let my agent read the safe context for my current account / A member whose context is unavailable still gets an answer"}};

/** Story: Let my agent read the safe context for my current account / Only the canonical member of the requested app can receive context (spec/sharedContext.md) */
export const initial: SharedContext = { phase: "CheckingAccount" };
/** Story: Let my agent read the safe context for my current account / Check the public labels and each confirmed shareable fact (spec/sharedContext.md) */
export const contextFacetLimit: number = 50;
/** Story: Let my agent read the safe context for my current account / Check the public labels and each confirmed shareable fact (spec/sharedContext.md) */
export const contextFacetSizeLimit: number = 300;
/** Story: Let my agent read the safe context for my current account / Active items list only the member's live matches with a safe summary (spec/sharedContext.md) */
export const contextActiveItemLimit: number = 20;

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: SharedContext): boolean {
  return true;
}

/** Story: Let my agent read the safe context for my current account / Only the canonical member of the requested app can receive context (spec/sharedContext.md) @throws {never} */
//@ pure
export function contextMode(windowActive: boolean, windowMode: string, baseMode: string): ContextMode {
  return windowActive ? (windowMode === "open" ? "ModeOpen" : (windowMode === "busy" ? "ModeBusy" : (windowMode === "traveling" ? "ModeTraveling" : (windowMode === "paused" ? "ModePaused" : "ModeUnavailable")))) : (baseMode === "normal" || baseMode === "open" || baseMode === "receiving" ? "ModeOpen" : (baseMode === "quiet" ? "ModeBusy" : (baseMode === "paused" ? "ModePaused" : "ModeUnavailable")));
}

/** Story: Let my agent read the safe context for my current account / Only the canonical member of the requested app can receive context (spec/sharedContext.md) @throws {never} */
//@ pure
export function canCheckAccount(context: SharedContext): boolean {
  return context.phase === "CheckingAccount";
}

/** Story: Let my agent read the safe context for my current account / Only the canonical member of the requested app can receive context (spec/sharedContext.md) @throws {never} */
//@ pure
export function checkAccount(context: SharedContext, canReadAccount: boolean): SharedContext {
  //@ ensures (inv(context) && canCheckAccount(context)) ==> stepContextRequiresFacetChecks(context, "checkAccount", \result)
  return { phase: canReadAccount ? "CheckingMembership" : "Withheld" };
}

/** Story: Let my agent read the safe context for my current account / Only the canonical member of the requested app can receive context (spec/sharedContext.md) @throws {never} */
//@ pure
export function canCheckMembership(context: SharedContext): boolean {
  return context.phase === "CheckingMembership";
}

/** Story: Let my agent read the safe context for my current account / Only the canonical member of the requested app can receive context (spec/sharedContext.md) @throws {never} */
//@ pure
export function checkMembership(context: SharedContext, exactMember: boolean): SharedContext {
  //@ ensures (inv(context) && canCheckMembership(context)) ==> stepContextRequiresFacetChecks(context, "checkMembership", \result)
  return { phase: exactMember ? "CheckingMember" : "Withheld" };
}

/** Story: Let my agent read the safe context for my current account / Only the canonical member of the requested app can receive context (spec/sharedContext.md) @throws {never} */
//@ pure
export function canCheckMember(context: SharedContext): boolean {
  return context.phase === "CheckingMember";
}

/** Story: Let my agent read the safe context for my current account / Only the canonical member of the requested app can receive context (spec/sharedContext.md) @throws {never} */
//@ pure
export function checkMember(context: SharedContext, memberAndModeExist: boolean): SharedContext {
  //@ ensures (inv(context) && canCheckMember(context)) ==> stepContextRequiresFacetChecks(context, "checkMember", \result)
  return { phase: memberAndModeExist ? "CheckingLabels" : "Withheld" };
}

/** Story: Let my agent read the safe context for my current account / Check the public labels and each confirmed shareable fact (spec/sharedContext.md) @throws {never} */
//@ pure
export function canCheckLabels(context: SharedContext): boolean {
  return context.phase === "CheckingLabels";
}

/** Story: Let my agent read the safe context for my current account / Check the public labels and each confirmed shareable fact (spec/sharedContext.md) @throws {never} */
//@ pure
export function checkLabels(context: SharedContext, labelsSafe: boolean): SharedContext {
  //@ ensures (inv(context) && canCheckLabels(context)) ==> stepContextRequiresFacetChecks(context, "checkLabels", \result)
  return { phase: labelsSafe ? "CheckingFacets" : "Withheld" };
}

/** Story: Let my agent read the safe context for my current account / Check the public labels and each confirmed shareable fact (spec/sharedContext.md) @throws {never} */
//@ pure
export function contextFacetEligible(own: boolean, shareable: boolean, confirmed: boolean, sensitive: boolean, withinValidity: boolean): boolean {
  return own && shareable && confirmed && !sensitive && withinValidity;
}

/** Story: Let my agent read the safe context for my current account / Check the public labels and each confirmed shareable fact (spec/sharedContext.md) @throws {never} */
//@ pure
export function contextFacetKept(rank: number, textSize: number): boolean {
  return rank >= 0 && rank < contextFacetLimit && textSize <= contextFacetSizeLimit;
}

/** Story: Let my agent read the safe context for my current account / Check the public labels and each confirmed shareable fact (spec/sharedContext.md) @throws {never} */
//@ pure
export function lawFactsPastTheLimitsAreDropped(rank: number, textSize: number): boolean {
  //@ ensures \result === true
  return !contextFacetKept(contextFacetLimit, textSize) && !contextFacetKept(rank, exact_sharedContext(contextFacetSizeLimit + 1)) && contextFacetKept(0, contextFacetSizeLimit);
}

/** Story: Let my agent read the safe context for my current account / Check the public labels and each confirmed shareable fact (spec/sharedContext.md) @throws {never} */
//@ pure
export function canCheckFacets(context: SharedContext): boolean {
  return context.phase === "CheckingFacets";
}

/** Story: Let my agent read the safe context for my current account / Check the public labels and each confirmed shareable fact (spec/sharedContext.md) @throws {never} */
//@ pure
export function checkFacets(context: SharedContext, facetCount: number, oversized: boolean): SharedContext {
  //@ ensures (inv(context) && canCheckFacets(context)) ==> stepContextRequiresFacetChecks(context, "checkFacets", \result)
  return { phase: facetCount <= contextFacetLimit && !oversized ? "ContextReady" : "Withheld" };
}

/** Story: Let my agent read the safe context for my current account / Check the public labels and each confirmed shareable fact (spec/sharedContext.md) @throws {never} */
//@ pure
export function stepContextRequiresFacetChecks(before: SharedContext, via: string, after: SharedContext): boolean {
  return !(after.phase === "ContextReady") || (before.phase === "CheckingFacets" && via === "checkFacets");
}

/** Story: Let my agent read the safe context for my current account / Check the public labels and each confirmed shareable fact (spec/sharedContext.md) @throws {never} */
//@ pure
export function sometimesCanReturnContext(context: SharedContext): boolean {
  return context.phase === "ContextReady";
}

/** Story: Let my agent read the safe context for my current account / Matching context requires local presence and eligible age (spec/sharedContext.md) @throws {never} */
//@ pure
export function contextSinglePlayer(present: boolean, ageEligible: boolean): boolean {
  return !(present && ageEligible);
}

/** Story: Let my agent read the safe context for my current account / Matching context requires local presence and eligible age (spec/sharedContext.md) @throws {never} */
//@ pure
export function lawIneligibleAgeIsSinglePlayer(present: boolean): boolean {
  //@ ensures \result === true
  return contextSinglePlayer(present, false);
}

/** Story: Let my agent read the safe context for my current account / Active items list only the member's live matches with a safe summary (spec/sharedContext.md) @throws {never} */
//@ pure
export function contextMatchItemShown(liveMatch: boolean, ageEligible: boolean, summarySafe: boolean): boolean {
  return liveMatch && ageEligible && summarySafe;
}

/** Story: Let my agent read the safe context for my current account / Active items list only the member's live matches with a safe summary (spec/sharedContext.md) @throws {never} */
//@ pure
export function contextActiveItemCount(shownMatches: number): number {
  return shownMatches < 0 ? 0 : (shownMatches > contextActiveItemLimit ? contextActiveItemLimit : shownMatches);
}

/** Story: Let my agent read the safe context for my current account / Active items list only the member's live matches with a safe summary (spec/sharedContext.md) @throws {never} */
//@ pure
export function lawActiveItemsAtMostTwenty(shownMatches: number): boolean {
  //@ ensures \result === true
  return contextActiveItemCount(shownMatches) >= 0 && contextActiveItemCount(shownMatches) <= contextActiveItemLimit;
}

/** Story: Let my agent read the safe context for my current account / Active items list only the member's live matches with a safe summary (spec/sharedContext.md) @throws {never} */
//@ pure
export function lawIneligibleAgeGetsNoActiveItem(liveMatch: boolean, summarySafe: boolean): boolean {
  //@ ensures \result === true
  return !contextMatchItemShown(liveMatch, false, summarySafe);
}

/** Story: Let my agent read the safe context for my current account / Active item summaries are distinct (spec/sharedContext.md) @throws {never} */
//@ pure
export function contextItemLabel(sameName: number, sameNameAndDay: number): ContextItemLabel {
  return sameName <= 1 ? "ItemLabelName" : (sameNameAndDay <= 1 ? "ItemLabelNameAndDay" : "ItemLabelLeftOut");
}

/** Story: Let my agent read the safe context for my current account / Active item summaries are distinct (spec/sharedContext.md) @throws {never} */
//@ pure
export function lawNameAloneOnlyWhenTheNameIsUnique(sameName: number, sameNameAndDay: number): boolean {
  //@ ensures \result === true
  return !(contextItemLabel(sameName, sameNameAndDay) === "ItemLabelName") || sameName <= 1;
}

/** Story: Let my agent read the safe context for my current account / Active item summaries are distinct (spec/sharedContext.md) @throws {never} */
//@ pure
export function lawDayLabelOnlyWhenNameAndDayAreUnique(sameName: number, sameNameAndDay: number): boolean {
  //@ ensures \result === true
  return !(contextItemLabel(sameName, sameNameAndDay) === "ItemLabelNameAndDay") || (sameName > 1 && sameNameAndDay <= 1);
}

/** Story: Let my agent read the safe context for my current account / A member whose context is unavailable still gets an answer (spec/sharedContext.md) @throws {never} */
//@ pure
export function openTurnAnswer(contextAvailable: boolean): OpenTurnAnswer {
  return contextAvailable ? "AnswerOpen" : "AnswerUnavailable";
}

/** Story: Let my agent read the safe context for my current account / A member whose context is unavailable still gets an answer (spec/sharedContext.md) @throws {never} */
//@ pure
export function lawUnavailableContextStillAnswers(contextAvailable: boolean): boolean {
  //@ ensures \result === true
  return openTurnAnswer(contextAvailable) === "AnswerUnavailable" === !contextAvailable;
}

/** Story: Let my agent read the safe context for my current account / A member whose context is unavailable still gets an answer (spec/sharedContext.md) @throws {never} */
//@ pure
export function unavailableReplySent(numberAdmitted: boolean, underJoinAge: boolean): boolean {
  return numberAdmitted && !underJoinAge;
}

/** Story: Let my agent read the safe context for my current account / A member whose context is unavailable still gets an answer (spec/sharedContext.md) @throws {never} */
//@ pure
export function lawRefusedNumberStaysSilent(underJoinAge: boolean): boolean {
  //@ ensures \result === true
  return !unavailableReplySent(false, underJoinAge);
}

/** Story: Let my agent read the safe context for my current account / A member whose context is unavailable still gets an answer (spec/sharedContext.md) @throws {never} */
//@ pure
export function lawUnderJoinAgeStaysSilent(numberAdmitted: boolean): boolean {
  //@ ensures \result === true
  return !unavailableReplySent(numberAdmitted, true);
}

/** Story: Let my agent read the safe context for my current account / A member whose context is unavailable still gets an answer (spec/sharedContext.md) @throws {never} */
//@ pure
export function lawAdmittedNumberGetsTheFixedReply(numberAdmitted: boolean): boolean {
  //@ ensures \result === true
  return !numberAdmitted || unavailableReplySent(numberAdmitted, false);
}

function adapter_field_sharedContext(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: SharedContext, event: Event): boolean {
  if (event.type === "checkAccount") return canCheckAccount(current);
  if (event.type === "checkMembership") return canCheckMembership(current);
  if (event.type === "checkMember") return canCheckMember(current);
  if (event.type === "checkLabels") return canCheckLabels(current);
  if (event.type === "checkFacets") return canCheckFacets(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: SharedContext, event: Event): SharedContext {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "checkAccount") return canCheckAccount(current) ? checkAccount(current, event.canReadAccount) : current;
  if (event.type === "checkMembership") return canCheckMembership(current) ? checkMembership(current, event.exactMember) : current;
  if (event.type === "checkMember") return canCheckMember(current) ? checkMember(current, event.memberAndModeExist) : current;
  if (event.type === "checkLabels") return canCheckLabels(current) ? checkLabels(current, event.labelsSafe) : current;
  if (event.type === "checkFacets") return canCheckFacets(current) ? checkFacets(current, event.facetCount, event.oversized) : current;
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
    if (type === "checkAccount") { const r0 = Object.hasOwn(raw, "canReadAccount") ? raw["canReadAccount"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkAccount", canReadAccount: p0 }; }
    if (type === "checkMembership") { const r0 = Object.hasOwn(raw, "exactMember") ? raw["exactMember"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkMembership", exactMember: p0 }; }
    if (type === "checkMember") { const r0 = Object.hasOwn(raw, "memberAndModeExist") ? raw["memberAndModeExist"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkMember", memberAndModeExist: p0 }; }
    if (type === "checkLabels") { const r0 = Object.hasOwn(raw, "labelsSafe") ? raw["labelsSafe"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkLabels", labelsSafe: p0 }; }
    if (type === "checkFacets") { const r0 = Object.hasOwn(raw, "facetCount") ? raw["facetCount"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "oversized") ? raw["oversized"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "checkFacets", facetCount: p0, oversized: p1 }; }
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
export function parseState(x: unknown): SharedContext | undefined {
  try {
    const parse_SharedContext = (v: unknown): SharedContext | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 1) return undefined; const f0_r0 = adapter_field_sharedContext(o0, "phase"); const f0_v0 = (f0_r0 === "CheckingAccount" || f0_r0 === "CheckingMembership" || f0_r0 === "CheckingMember" || f0_r0 === "CheckingLabels" || f0_r0 === "CheckingFacets" || f0_r0 === "ContextReady" || f0_r0 === "Withheld") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; return { phase: f0_v0 }; };
    const parsed: SharedContext | undefined = parse_SharedContext(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): SharedContext {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_sharedContext(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}
