// GENERATED from spec/lovePlan.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny



/** Story: Get a public date plan for a permitted match / Recheck both members before making a plan (spec/lovePlan.md) @throws {never} */
//@ pure
export function loveDateProfilesAllowed(distinct: boolean, bothAdult: boolean, bothOptedIn: boolean, eitherPaused: boolean): boolean {
  return distinct && bothAdult && bothOptedIn && !eitherPaused;
}

/** Story: Get a public date plan for a permitted match / Recheck both members before making a plan (spec/lovePlan.md) @throws {never} */
//@ pure
export function loveDatePairAllowed(blocked: boolean, held: boolean): boolean {
  return !(blocked || held);
}

/** Story: Get a public date plan for a permitted match / Recheck both members before making a plan (spec/lovePlan.md) @throws {never} */
//@ pure
export function lawLoveDateDoesNotPlanForYoungMembers(distinct: boolean, bothOptedIn: boolean, eitherPaused: boolean): boolean {
  //@ ensures \result === true
  return !loveDateProfilesAllowed(distinct, false, bothOptedIn, eitherPaused);
}

/** Story: Get a public date plan for a permitted match / Recheck both members before making a plan (spec/lovePlan.md) @throws {never} */
//@ pure
export function lawLoveDateBlockPreventsPlan(held: boolean): boolean {
  //@ ensures \result === true
  return !loveDatePairAllowed(true, held);
}

/** Story: Get a public date plan for a permitted match / Recheck both members before making a plan (spec/lovePlan.md) @throws {never} */
//@ pure
export function lawLoveDateHoldPreventsPlan(blocked: boolean): boolean {
  //@ ensures \result === true
  return !loveDatePairAllowed(blocked, true);
}
