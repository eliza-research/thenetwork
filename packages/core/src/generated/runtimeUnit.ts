// GENERATED from spec/runtimeUnit.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success (spec/runtimeUnit.md) */
export type UnitPhase = "LoadingSnapshot" | "RestoringSnapshot" | "RunningAction" | "SavingState" | "StateSaved";
/** Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success (spec/runtimeUnit.md) */
export interface RuntimeUnit { phase: UnitPhase }
/** Story: Work from the latest saved network state / A prepared engine result commits only for members whose evidence did not change (spec/runtimeUnit.md) */
export type EvidenceOwner = "SharedEvidence" | "MemberEvidence" | "EventEvidence";
/** Story: Work from the latest saved network state / Runtime follow-up depends on the adapter and whether the tick ran (spec/runtimeUnit.md) */
export type StartupPlan = "RecoverDeliveryQueue" | "RepairProjection";

/** One variant per transition in the spec. */
export type Event =
  | { type: "recordLoad"; snapshotFound: boolean }
  | { type: "recordRestore" }
  | { type: "recordAction" }
  | { type: "recordSave" };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/runtimeUnit.md","transitions":{"recordLoad":"Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success","recordRestore":"Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success","recordAction":"Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success","recordSave":"Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success"},"guards":{"recordLoad":"Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success","recordRestore":"Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success","recordAction":"Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success","recordSave":"Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success"},"schemas":{"UnitPhase":"Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success","RuntimeUnit":"Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success","EvidenceOwner":"Story: Work from the latest saved network state / A prepared engine result commits only for members whose evidence did not change","StartupPlan":"Story: Work from the latest saved network state / Runtime follow-up depends on the adapter and whether the tick ran"}};

/** Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success (spec/runtimeUnit.md) */
export const initial: RuntimeUnit = { phase: "LoadingSnapshot" };
/** Story: Work from the latest saved network state / The engine runs on a snapshot outside the store lock (spec/runtimeUnit.md) */
export const maxEngineAttempts: number = 2;

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: RuntimeUnit): boolean {
  return true;
}

/** Story: Work from the latest saved network state / A tick skips a busy store while an inbound or staff action waits (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function tickMayTryLock(locallyBusy: boolean): boolean {
  return !locallyBusy;
}

/** Story: Work from the latest saved network state / A tick skips a busy store while an inbound or staff action waits (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function tickMayEnter(acquired: boolean): boolean {
  return acquired;
}

/** Story: Work from the latest saved network state / A tick skips a busy store while an inbound or staff action waits (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function lawBusyTickSkips(locallyBusy: boolean): boolean {
  //@ ensures \result === true
  return !locallyBusy || !tickMayTryLock(locallyBusy);
}

/** Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function canRecordLoad(unit: RuntimeUnit): boolean {
  return unit.phase === "LoadingSnapshot";
}

/** Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function recordLoad(unit: RuntimeUnit, snapshotFound: boolean): RuntimeUnit {
  //@ ensures (inv(unit) && canRecordLoad(unit)) ==> stepSaveFollowsAction(unit, "recordLoad", \result)
  return { phase: snapshotFound ? "RestoringSnapshot" : "RunningAction" };
}

/** Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function canRecordRestore(unit: RuntimeUnit): boolean {
  return unit.phase === "RestoringSnapshot";
}

/** Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function recordRestore(unit: RuntimeUnit): RuntimeUnit {
  //@ ensures (inv(unit) && canRecordRestore(unit)) ==> stepSaveFollowsAction(unit, "recordRestore", \result)
  return { phase: "RunningAction" };
}

/** Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function canRecordAction(unit: RuntimeUnit): boolean {
  return unit.phase === "RunningAction";
}

/** Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function recordAction(unit: RuntimeUnit): RuntimeUnit {
  //@ ensures (inv(unit) && canRecordAction(unit)) ==> stepSaveFollowsAction(unit, "recordAction", \result)
  return { phase: "SavingState" };
}

/** Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function canRecordSave(unit: RuntimeUnit): boolean {
  return unit.phase === "SavingState";
}

/** Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function recordSave(unit: RuntimeUnit): RuntimeUnit {
  //@ ensures (inv(unit) && canRecordSave(unit)) ==> stepSaveFollowsAction(unit, "recordSave", \result)
  return { phase: "StateSaved" };
}

/** Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function stepSaveFollowsAction(before: RuntimeUnit, via: string, after: RuntimeUnit): boolean {
  return !(after.phase === "StateSaved") || (before.phase === "SavingState" && via === "recordSave");
}

/** Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function sometimesCanSave(unit: RuntimeUnit): boolean {
  return unit.phase === "StateSaved";
}

/** Story: Work from the latest saved network state / The engine runs on a snapshot outside the store lock (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function tickMayStartBesideEngine(engineInFlight: boolean): boolean {
  return !engineInFlight;
}

/** Story: Work from the latest saved network state / The engine runs on a snapshot outside the store lock (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function engineAttemptAllowed(attempt: number): boolean {
  return attempt >= 0 && attempt < maxEngineAttempts;
}

/** Story: Work from the latest saved network state / The engine runs on a snapshot outside the store lock (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function lawComputingTickSkips(engineInFlight: boolean): boolean {
  //@ ensures \result === true
  return !engineInFlight || !tickMayStartBesideEngine(engineInFlight);
}

/** Story: Work from the latest saved network state / A prepared engine result commits only for members whose evidence did not change (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function evidenceOwner(publicEvent: boolean, namesMember: boolean): EvidenceOwner {
  return publicEvent ? "EventEvidence" : (namesMember ? "MemberEvidence" : "SharedEvidence");
}

/** Story: Work from the latest saved network state / A prepared engine result commits only for members whose evidence did not change (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function lawMemberEntryIsNeverShared(publicEvent: boolean, namesMember: boolean): boolean {
  //@ ensures \result === true
  return !namesMember || evidenceOwner(publicEvent, namesMember) !== "SharedEvidence";
}

/** Story: Work from the latest saved network state / A prepared engine result commits only for members whose evidence did not change (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function lawEventEntryIsItsOwnEvidence(publicEvent: boolean, namesMember: boolean): boolean {
  //@ ensures \result === true
  return !publicEvent || evidenceOwner(publicEvent, namesMember) === "EventEvidence";
}

/** Story: Work from the latest saved network state / A prepared engine result commits only for members whose evidence did not change (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function preparedRunUsable(sameKey: boolean, sameConfig: boolean, sameSharedEvidence: boolean): boolean {
  return sameKey && sameConfig && sameSharedEvidence;
}

/** Story: Work from the latest saved network state / A prepared engine result commits only for members whose evidence did not change (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function preparedItemCommits(runUsable: boolean, named: string[], changed: string[]): boolean {
  return runUsable && !named.some((owner: string) => changed.includes(owner));
}

/** Story: Work from the latest saved network state / A prepared engine result commits only for members whose evidence did not change (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function lawChangedOwnerNeverCommits(runUsable: boolean, named: string[], changed: string[], owner: string): boolean {
  //@ ensures \result === true
  return !(named.includes(owner) && changed.includes(owner)) || !preparedItemCommits(runUsable, named, changed);
}

/** Story: Work from the latest saved network state / A prepared engine result commits only for members whose evidence did not change (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function lawUnchangedItemOfUsableRunCommits(named: string[], changed: string[]): boolean {
  //@ ensures \result === true
  return !(!named.some((owner: string) => !(!changed.includes(owner)))) || preparedItemCommits(true, named, changed);
}

/** Story: Work from the latest saved network state / A prepared engine result commits only for members whose evidence did not change (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function lawStaleRunNeverCommits(sameKey: boolean, sameConfig: boolean, sameSharedEvidence: boolean, named: string[], changed: string[]): boolean {
  //@ ensures \result === true
  return !(!preparedRunUsable(sameKey, sameConfig, sameSharedEvidence)) || !preparedItemCommits(preparedRunUsable(sameKey, sameConfig, sameSharedEvidence), named, changed);
}

/** Story: Work from the latest saved network state / Runtime follow-up depends on the adapter and whether the tick ran (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function matchingDisabledByRegistry(matchingAllowed: boolean): boolean {
  return !matchingAllowed;
}

/** Story: Work from the latest saved network state / Runtime follow-up depends on the adapter and whether the tick ran (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function startupPlan(queuedAdapter: boolean): StartupPlan {
  return queuedAdapter ? "RecoverDeliveryQueue" : "RepairProjection";
}

/** Story: Work from the latest saved network state / Runtime follow-up depends on the adapter and whether the tick ran (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function tickRepairsProjection(ran: boolean, queuedAdapter: boolean): boolean {
  return ran && !queuedAdapter;
}

/** Story: Work from the latest saved network state / Runtime follow-up depends on the adapter and whether the tick ran (spec/runtimeUnit.md) @throws {never} */
//@ pure
export function tickRunsFollowup(ran: boolean, hookConfigured: boolean): boolean {
  return ran && hookConfigured;
}

function adapter_field_runtimeUnit(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: RuntimeUnit, event: Event): boolean {
  if (event.type === "recordLoad") return canRecordLoad(current);
  if (event.type === "recordRestore") return canRecordRestore(current);
  if (event.type === "recordAction") return canRecordAction(current);
  if (event.type === "recordSave") return canRecordSave(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: RuntimeUnit, event: Event): RuntimeUnit {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "recordLoad") return canRecordLoad(current) ? recordLoad(current, event.snapshotFound) : current;
  if (event.type === "recordRestore") return canRecordRestore(current) ? recordRestore(current) : current;
  if (event.type === "recordAction") return canRecordAction(current) ? recordAction(current) : current;
  if (event.type === "recordSave") return canRecordSave(current) ? recordSave(current) : current;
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
    if (type === "recordLoad") { const r0 = Object.hasOwn(raw, "snapshotFound") ? raw["snapshotFound"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "recordLoad", snapshotFound: p0 }; }
    if (type === "recordRestore") return { type: "recordRestore" };
    if (type === "recordAction") return { type: "recordAction" };
    if (type === "recordSave") return { type: "recordSave" };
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
export function parseState(x: unknown): RuntimeUnit | undefined {
  try {
    const parse_RuntimeUnit = (v: unknown): RuntimeUnit | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 1) return undefined; const f0_r0 = adapter_field_runtimeUnit(o0, "phase"); const f0_v0 = (f0_r0 === "LoadingSnapshot" || f0_r0 === "RestoringSnapshot" || f0_r0 === "RunningAction" || f0_r0 === "SavingState" || f0_r0 === "StateSaved") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; return { phase: f0_v0 }; };
    const parsed: RuntimeUnit | undefined = parse_RuntimeUnit(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): RuntimeUnit {
  //@ ensures inv(\result)
  return initial;
}
