// GENERATED from spec/participationWindow.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Set availability for a time window / STOP takes precedence over a participation setting (spec/participationWindow.md) */
export type ParticipationOverride = "KeepBase" | "UseNormal" | "UseQuiet" | "UsePaused";

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/participationWindow.md","transitions":{},"guards":{},"schemas":{"ParticipationOverride":"Story: Set availability for a time window / STOP takes precedence over a participation setting"}};


/** Story: Set availability for a time window / A window starts inclusively and ends exclusively (spec/participationWindow.md) @throws {never} */
//@ pure
export function validWindow(hasStart: boolean, hasEnd: boolean, startAt: number, endAt: number): boolean {
  return !(hasStart && hasEnd) || startAt < endAt;
}

/** Story: Set availability for a time window / A window starts inclusively and ends exclusively (spec/participationWindow.md) @throws {never} */
//@ pure
export function windowIsActive(optedOut: boolean, hasWindow: boolean, hasStart: boolean, hasEnd: boolean, startAt: number, endAt: number, asOf: number): boolean {
  return !optedOut && hasWindow && (!hasStart || startAt <= asOf) && (!hasEnd || asOf < endAt);
}

/** Story: Set availability for a time window / A window starts inclusively and ends exclusively (spec/participationWindow.md) @throws {never} */
//@ pure
export function lawAWindowCannotContinueAtItsEnd(startAt: number, endAt: number): boolean {
  //@ ensures \result === true
  return !windowIsActive(false, true, true, true, startAt, endAt, endAt);
}

/** Story: Set availability for a time window / STOP takes precedence over a participation setting (spec/participationWindow.md) @throws {never} */
//@ pure
export function participationWindowModeKnown(scheduledMode: string): boolean {
  return (["open", "paused", "busy", "traveling"] as string[]).includes(scheduledMode);
}

/** Story: Set availability for a time window / STOP takes precedence over a participation setting (spec/participationWindow.md) @throws {never} */
//@ pure
export function participationOverride(optedOut: boolean, windowActive: boolean, scheduledMode: string): ParticipationOverride {
  return optedOut ? "UsePaused" : (!windowActive ? "KeepBase" : (scheduledMode === "open" ? "UseNormal" : (scheduledMode === "paused" ? "UsePaused" : (participationWindowModeKnown(scheduledMode) ? "UseQuiet" : "KeepBase"))));
}

/** Story: Set availability for a time window / STOP takes precedence over a participation setting (spec/participationWindow.md) @throws {never} */
//@ pure
export function lawStopAlwaysPauses(windowActive: boolean, scheduledMode: string): boolean {
  //@ ensures \result === true
  return participationOverride(true, windowActive, scheduledMode) === "UsePaused";
}

/** Story: Set availability for a time window / STOP takes precedence over a participation setting (spec/participationWindow.md) @throws {never} */
//@ pure
export function lawUnknownModeKeepsBase(scheduledMode: string): boolean {
  //@ ensures \result === true
  return !(!participationWindowModeKnown(scheduledMode)) || participationOverride(false, true, scheduledMode) === "KeepBase";
}
