// Generated from spec/runtimeUnit.md via Vibestack and VibeLang. Run pnpm run spec:sync.
import * as M from "./runtimeUnit.js";
import * as adapter_runtime from "./_machine.js";
/** @throws {never} */
export const adapter_rules = M.adapter_rules;
/** Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success (spec/runtimeUnit.md) @throws {never} */
export const initial = M.initial;
/** Story: Work from the latest saved network state / The engine runs on a snapshot outside the store lock (spec/runtimeUnit.md) @throws {never} */
export const maxEngineAttempts = M.maxEngineAttempts;
/** Every `always` rule at once. Holds initially and after every transition. @throws {never} @throws {never} */
export function inv(current) { return M.inv(current); }
/** Story: Work from the latest saved network state / A tick skips a busy store while an inbound or staff action waits (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function tickMayTryLock(locallyBusy) { return M.tickMayTryLock(locallyBusy); }
/** Story: Work from the latest saved network state / A tick skips a busy store while an inbound or staff action waits (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function tickMayEnter(acquired) { return M.tickMayEnter(acquired); }
/** Story: Work from the latest saved network state / A tick skips a busy store while an inbound or staff action waits (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function lawBusyTickSkips(locallyBusy) { return M.lawBusyTickSkips(locallyBusy); }
/** Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function canRecordLoad(unit) { return M.canRecordLoad(unit); }
/** Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function recordLoad(unit, snapshotFound) { return M.recordLoad(unit, snapshotFound); }
/** Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function canRecordRestore(unit) { return M.canRecordRestore(unit); }
/** Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function recordRestore(unit) { return M.recordRestore(unit); }
/** Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function canRecordAction(unit) { return M.canRecordAction(unit); }
/** Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function recordAction(unit) { return M.recordAction(unit); }
/** Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function canRecordSave(unit) { return M.canRecordSave(unit); }
/** Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function recordSave(unit) { return M.recordSave(unit); }
/** Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function stepSaveFollowsAction(before, via, after) { return M.stepSaveFollowsAction(before, via, after); }
/** Story: Work from the latest saved network state / Restore a saved snapshot before running and make one save after success (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function sometimesCanSave(unit) { return M.sometimesCanSave(unit); }
/** Story: Work from the latest saved network state / The engine runs on a snapshot outside the store lock (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function tickMayStartBesideEngine(engineInFlight) { return M.tickMayStartBesideEngine(engineInFlight); }
/** Story: Work from the latest saved network state / The engine runs on a snapshot outside the store lock (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function engineAttemptAllowed(attempt) { return M.engineAttemptAllowed(attempt); }
/** Story: Work from the latest saved network state / The engine runs on a snapshot outside the store lock (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function lawComputingTickSkips(engineInFlight) { return M.lawComputingTickSkips(engineInFlight); }
/** Story: Work from the latest saved network state / A prepared engine result commits only for members whose evidence did not change (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function evidenceOwner(publicEvent, namesMember) { return M.evidenceOwner(publicEvent, namesMember); }
/** Story: Work from the latest saved network state / A prepared engine result commits only for members whose evidence did not change (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function lawMemberEntryIsNeverShared(publicEvent, namesMember) { return M.lawMemberEntryIsNeverShared(publicEvent, namesMember); }
/** Story: Work from the latest saved network state / A prepared engine result commits only for members whose evidence did not change (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function lawEventEntryIsItsOwnEvidence(publicEvent, namesMember) { return M.lawEventEntryIsItsOwnEvidence(publicEvent, namesMember); }
/** Story: Work from the latest saved network state / A prepared engine result commits only for members whose evidence did not change (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function preparedRunUsable(sameKey, sameConfig, sameSharedEvidence) { return M.preparedRunUsable(sameKey, sameConfig, sameSharedEvidence); }
/** Story: Work from the latest saved network state / A prepared engine result commits only for members whose evidence did not change (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function preparedItemCommits(runUsable, named, changed) { return M.preparedItemCommits(runUsable, named, changed); }
/** Story: Work from the latest saved network state / A prepared engine result commits only for members whose evidence did not change (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function lawChangedOwnerNeverCommits(runUsable, named, changed, owner) { return M.lawChangedOwnerNeverCommits(runUsable, named, changed, owner); }
/** Story: Work from the latest saved network state / A prepared engine result commits only for members whose evidence did not change (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function lawUnchangedItemOfUsableRunCommits(named, changed) { return M.lawUnchangedItemOfUsableRunCommits(named, changed); }
/** Story: Work from the latest saved network state / A prepared engine result commits only for members whose evidence did not change (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function lawStaleRunNeverCommits(sameKey, sameConfig, sameSharedEvidence, named, changed) { return M.lawStaleRunNeverCommits(sameKey, sameConfig, sameSharedEvidence, named, changed); }
/** Story: Work from the latest saved network state / Runtime follow-up depends on the adapter and whether the tick ran (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function matchingDisabledByRegistry(matchingAllowed) { return M.matchingDisabledByRegistry(matchingAllowed); }
/** Story: Work from the latest saved network state / Runtime follow-up depends on the adapter and whether the tick ran (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function startupPlan(queuedAdapter) { return M.startupPlan(queuedAdapter); }
/** Story: Work from the latest saved network state / Runtime follow-up depends on the adapter and whether the tick ran (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function tickRepairsProjection(ran, queuedAdapter) { return M.tickRepairsProjection(ran, queuedAdapter); }
/** Story: Work from the latest saved network state / Runtime follow-up depends on the adapter and whether the tick ran (spec/runtimeUnit.md) @throws {never} @throws {never} */
export function tickRunsFollowup(ran, hookConfigured) { return M.tickRunsFollowup(ran, hookConfigured); }
/** Do the rules allow this event in this state? @throws {never} @throws {never} */
export function enabled(current, event) { return M.enabled(current, event); }
/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} @throws {never} */
export function step(current, event) { return M.step(current, event); }
/** Turn an untrusted value into an event, or undefined if it is not one. Use it wherever events enter the program: the proofs assume whole numbers and plain data, and this is what makes that true. The result is a fresh copy with exactly the fields the event has, so nothing the caller keeps can change it afterwards. @throws {never} @throws {never} */
export function parseEvent(x) { return M.parseEvent(x); }
/** Turn an untrusted value, such as a state loaded from storage, into a state, or undefined if it is not one. It must have exactly the state's shape (no other fields, whole numbers within their declared bounds, sets that hold nothing twice, prototype-free maps) and satisfy every `always` rule. The result is a fresh copy, so nothing the caller keeps can change it afterwards. @throws {never} @throws {never} */
export function parseState(x) { return M.parseState(x); }
const snapshot_frozen_runtimeUnit = new WeakSet();
/** @throws {never} */
export function snapshot_runtimeUnit(value) {
    if (value === null || typeof value !== "object" || snapshot_frozen_runtimeUnit.has(value))
        return value;
    if (!Object.isFrozen(value))
        Object.freeze(value);
    snapshot_frozen_runtimeUnit.add(value);
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++)
            snapshot_runtimeUnit(value[i]);
    }
    else {
        for (const key of Object.keys(value))
            snapshot_runtimeUnit(value[key]);
    }
    return value;
}
function snapshot_copy_runtimeUnit(value, seen) {
    if (value === null || typeof value !== "object" || snapshot_frozen_runtimeUnit.has(value))
        return value;
    const existing = seen.get(value);
    if (existing !== undefined)
        return existing;
    if (Array.isArray(value)) {
        const copy = new Array(value.length);
        seen.set(value, copy);
        for (let i = 0; i < value.length; i++)
            copy[i] = snapshot_copy_runtimeUnit(value[i], seen);
        Object.freeze(copy);
        snapshot_frozen_runtimeUnit.add(copy);
        return copy;
    }
    const copy = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
    seen.set(value, copy);
    for (const key of Object.keys(value)) {
        const item = snapshot_copy_runtimeUnit(value[key], seen);
        if (key === "__proto__")
            Object.defineProperty(copy, key, { value: item, enumerable: true, configurable: true, writable: true });
        else
            copy[key] = item;
    }
    Object.freeze(copy);
    snapshot_frozen_runtimeUnit.add(copy);
    return copy;
}
/** @throws {never} */
export function snapshot_in_runtimeUnit(value) {
    if (value === null || typeof value !== "object" || snapshot_frozen_runtimeUnit.has(value))
        return value;
    if (!Array.isArray(value)) {
        const keys = Object.keys(value);
        let flat = true;
        for (const key of keys) {
            const item = value[key];
            if (item !== null && typeof item === "object" && !snapshot_frozen_runtimeUnit.has(item)) {
                flat = false;
                break;
            }
        }
        if (flat) {
            const copy = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
            for (const key of keys) {
                const item = value[key];
                if (key === "__proto__")
                    Object.defineProperty(copy, key, { value: item, enumerable: true, configurable: true, writable: true });
                else
                    copy[key] = item;
            }
            Object.freeze(copy);
            snapshot_frozen_runtimeUnit.add(copy);
            return copy;
        }
    }
    return snapshot_copy_runtimeUnit(value, new WeakMap());
}
/** @throws {never} */
export function snapshot_cache_set_runtimeUnit(cache, key, raw, state) {
    cache.delete(key);
    cache.set(key, { raw, state });
    if (cache.size > 128) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined)
            cache.delete(oldest);
    }
}
/** @throws {never} */
export function adapter_prove_runtimeUnit(state, event) { return adapter_runtime.prove("runtimeUnit", state, event); }
/** @throws {never} */
export function adapter_stringify_runtimeUnit(value) { return JSON.stringify(value); }
