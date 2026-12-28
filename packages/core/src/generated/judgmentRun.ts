// GENERATED from spec/judgmentRun.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Review the strongest possible matches in order / The rubric pass enables the run (spec/judgmentRun.md) */
export type JudgmentPhase = "AwaitingSetup" | "Screening" | "Rubric" | "DeepReview" | "Complete";
/** Story: Review the strongest possible matches in order / The rubric pass enables the run (spec/judgmentRun.md) */
export interface PassOption { enabled: boolean; limit: number; supported: boolean }
/** Story: Review the strongest possible matches in order / The rubric pass enables the run (spec/judgmentRun.md) */
export interface JudgmentRun { phase: JudgmentPhase; deepAllowed: boolean }

/** One variant per transition in the spec. */
export type Event =
  | { type: "configureRun"; rubricOption: PassOption; screenOption: PassOption }
  | { type: "finishScreen" }
  | { type: "finishRubric"; deepOption: PassOption }
  | { type: "finishDeepReview" };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/judgmentRun.md","transitions":{"configureRun":"Story: Review the strongest possible matches in order / The rubric pass enables the run","finishScreen":"Story: Review the strongest possible matches in order / Each completed pass advances the run once","finishRubric":"Story: Review the strongest possible matches in order / Each completed pass advances the run once","finishDeepReview":"Story: Review the strongest possible matches in order / Each completed pass advances the run once"},"guards":{"configureRun":"Story: Review the strongest possible matches in order / The rubric pass enables the run","finishScreen":"Story: Review the strongest possible matches in order / Each completed pass advances the run once","finishRubric":"Story: Review the strongest possible matches in order / Each completed pass advances the run once","finishDeepReview":"Story: Review the strongest possible matches in order / Each completed pass advances the run once"},"schemas":{"JudgmentPhase":"Story: Review the strongest possible matches in order / The rubric pass enables the run","PassOption":"Story: Review the strongest possible matches in order / The rubric pass enables the run","JudgmentRun":"Story: Review the strongest possible matches in order / The rubric pass enables the run"}};

/** Story: Review the strongest possible matches in order / The rubric pass enables the run (spec/judgmentRun.md) */
export const initial: JudgmentRun = { phase: "AwaitingSetup", deepAllowed: false };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: JudgmentRun): boolean {
  return alwaysDeepReviewWasEnabled(current);
}

/** Story: Review the strongest possible matches in order / The rubric pass enables the run (spec/judgmentRun.md) @throws {never} */
//@ pure
export function passAvailable(option: PassOption): boolean {
  return option.enabled && option.limit > 0 && option.supported;
}

/** Story: Review the strongest possible matches in order / The rubric pass enables the run (spec/judgmentRun.md) @throws {never} */
//@ pure
export function canConfigureRun(review: JudgmentRun): boolean {
  return review.phase === "AwaitingSetup";
}

/** Story: Review the strongest possible matches in order / The rubric pass enables the run (spec/judgmentRun.md) @throws {never} */
//@ pure
export function configureRun(review: JudgmentRun, rubricOption: PassOption, screenOption: PassOption): JudgmentRun {
  //@ ensures (inv(review) && canConfigureRun(review)) ==> alwaysDeepReviewWasEnabled(\result)
  //@ ensures (inv(review) && canConfigureRun(review)) ==> stepDeepReviewFollowsRubric(review, \result)
  //@ ensures (inv(review) && canConfigureRun(review)) ==> stepCompletedRunStaysClosed(review, \result)
  return !passAvailable(rubricOption) ? ({ ...review, phase: "Complete" } as JudgmentRun) : ({ ...review, phase: passAvailable(screenOption) ? "Screening" : "Rubric" } as JudgmentRun);
}

/** Story: Review the strongest possible matches in order / Each completed pass advances the run once (spec/judgmentRun.md) @throws {never} */
//@ pure
export function canFinishScreen(review: JudgmentRun): boolean {
  return review.phase === "Screening";
}

/** Story: Review the strongest possible matches in order / Each completed pass advances the run once (spec/judgmentRun.md) @throws {never} */
//@ pure
export function finishScreen(review: JudgmentRun): JudgmentRun {
  //@ ensures (inv(review) && canFinishScreen(review)) ==> alwaysDeepReviewWasEnabled(\result)
  //@ ensures (inv(review) && canFinishScreen(review)) ==> stepDeepReviewFollowsRubric(review, \result)
  //@ ensures (inv(review) && canFinishScreen(review)) ==> stepCompletedRunStaysClosed(review, \result)
  return { ...review, phase: "Rubric" };
}

/** Story: Review the strongest possible matches in order / Each completed pass advances the run once (spec/judgmentRun.md) @throws {never} */
//@ pure
export function canFinishRubric(review: JudgmentRun): boolean {
  return review.phase === "Rubric";
}

/** Story: Review the strongest possible matches in order / Each completed pass advances the run once (spec/judgmentRun.md) @throws {never} */
//@ pure
export function finishRubric(review: JudgmentRun, deepOption: PassOption): JudgmentRun {
  //@ ensures (inv(review) && canFinishRubric(review)) ==> alwaysDeepReviewWasEnabled(\result)
  //@ ensures (inv(review) && canFinishRubric(review)) ==> stepDeepReviewFollowsRubric(review, \result)
  //@ ensures (inv(review) && canFinishRubric(review)) ==> stepCompletedRunStaysClosed(review, \result)
  return passAvailable(deepOption) ? ({ phase: "DeepReview", deepAllowed: true } as JudgmentRun) : ({ ...review, phase: "Complete" } as JudgmentRun);
}

/** Story: Review the strongest possible matches in order / Each completed pass advances the run once (spec/judgmentRun.md) @throws {never} */
//@ pure
export function canFinishDeepReview(review: JudgmentRun): boolean {
  return review.phase === "DeepReview";
}

/** Story: Review the strongest possible matches in order / Each completed pass advances the run once (spec/judgmentRun.md) @throws {never} */
//@ pure
export function finishDeepReview(review: JudgmentRun): JudgmentRun {
  //@ ensures (inv(review) && canFinishDeepReview(review)) ==> alwaysDeepReviewWasEnabled(\result)
  //@ ensures (inv(review) && canFinishDeepReview(review)) ==> stepDeepReviewFollowsRubric(review, \result)
  //@ ensures (inv(review) && canFinishDeepReview(review)) ==> stepCompletedRunStaysClosed(review, \result)
  return { ...review, phase: "Complete" };
}

/** Story: Review the strongest possible matches in order / Each completed pass advances the run once (spec/judgmentRun.md) @throws {never} */
//@ pure
export function alwaysDeepReviewWasEnabled(review: JudgmentRun): boolean {
  return !(review.phase === "DeepReview") || review.deepAllowed;
}

/** Story: Review the strongest possible matches in order / Each completed pass advances the run once (spec/judgmentRun.md) @throws {never} */
//@ pure
export function stepDeepReviewFollowsRubric(before: JudgmentRun, after: JudgmentRun): boolean {
  return !(before.phase !== "DeepReview" && after.phase === "DeepReview") || before.phase === "Rubric";
}

/** Story: Review the strongest possible matches in order / Each completed pass advances the run once (spec/judgmentRun.md) @throws {never} */
//@ pure
export function stepCompletedRunStaysClosed(before: JudgmentRun, after: JudgmentRun): boolean {
  return !(before.phase === "Complete") || equal_judgmentRun(after, before);
}

/** Story: Review the strongest possible matches in order / Each completed pass advances the run once (spec/judgmentRun.md) @throws {never} */
//@ pure
export function sometimesScreening(review: JudgmentRun): boolean {
  return review.phase === "Screening";
}

/** Story: Review the strongest possible matches in order / Each completed pass advances the run once (spec/judgmentRun.md) @throws {never} */
//@ pure
export function sometimesDeepReview(review: JudgmentRun): boolean {
  return review.phase === "DeepReview";
}

/** Story: Review the strongest possible matches in order / Each completed pass advances the run once (spec/judgmentRun.md) @throws {never} */
//@ pure
export function sometimesComplete(review: JudgmentRun): boolean {
  return review.phase === "Complete";
}

function adapter_field_judgmentRun(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: JudgmentRun, event: Event): boolean {
  if (event.type === "configureRun") return canConfigureRun(current);
  if (event.type === "finishScreen") return canFinishScreen(current);
  if (event.type === "finishRubric") return canFinishRubric(current);
  if (event.type === "finishDeepReview") return canFinishDeepReview(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: JudgmentRun, event: Event): JudgmentRun {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "configureRun") return canConfigureRun(current) ? configureRun(current, event.rubricOption, event.screenOption) : current;
  if (event.type === "finishScreen") return canFinishScreen(current) ? finishScreen(current) : current;
  if (event.type === "finishRubric") return canFinishRubric(current) ? finishRubric(current, event.deepOption) : current;
  if (event.type === "finishDeepReview") return canFinishDeepReview(current) ? finishDeepReview(current) : current;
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
    const parse_PassOption = (v: unknown): PassOption | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const f0_r0 = Object.hasOwn(o0, "enabled") ? o0["enabled"] : undefined; const f0_v0 = typeof f0_r0 === "boolean" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "limit") ? o0["limit"] : undefined; const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "supported") ? o0["supported"] : undefined; const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; return { enabled: f0_v0, limit: f0_v1, supported: f0_v2 }; };
    if (type === "configureRun") { const r0 = Object.hasOwn(raw, "rubricOption") ? raw["rubricOption"] : undefined; const p0 = parse_PassOption(r0); if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "screenOption") ? raw["screenOption"] : undefined; const p1 = parse_PassOption(r1); if (p1 === undefined) return undefined; return { type: "configureRun", rubricOption: p0, screenOption: p1 }; }
    if (type === "finishScreen") return { type: "finishScreen" };
    if (type === "finishRubric") { const r0 = Object.hasOwn(raw, "deepOption") ? raw["deepOption"] : undefined; const p0 = parse_PassOption(r0); if (p0 === undefined) return undefined; return { type: "finishRubric", deepOption: p0 }; }
    if (type === "finishDeepReview") return { type: "finishDeepReview" };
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
export function parseState(x: unknown): JudgmentRun | undefined {
  try {
    const parse_JudgmentRun = (v: unknown): JudgmentRun | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 2) return undefined; const f0_r0 = adapter_field_judgmentRun(o0, "phase"); const f0_v0 = (f0_r0 === "AwaitingSetup" || f0_r0 === "Screening" || f0_r0 === "Rubric" || f0_r0 === "DeepReview" || f0_r0 === "Complete") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_judgmentRun(o0, "deepAllowed"); const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; return { phase: f0_v0, deepAllowed: f0_v1 }; };
    const parsed: JudgmentRun | undefined = parse_JudgmentRun(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): JudgmentRun {
  //@ ensures inv(\result)
  return initial;
}

/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set). @throws {never} */
export function equal_judgmentRun(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equal_judgmentRun(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => Object.hasOwn(b, k) && equal_judgmentRun((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
