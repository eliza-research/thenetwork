// Generated from spec/backendLifecycle.md via Vibestack and VibeLang. Run pnpm run spec:sync.
import * as M from "./backendLifecycle.js";
import * as adapter_runtime from "./_machine.js";
/** @throws {never} */
export const adapter_rules = M.adapter_rules;
/** Story: Run one tick per worker at a time / Reserve each tick worker before starting its work (spec/backendLifecycle.md) @throws {never} */
export const initial = M.initial;
/** Every `always` rule at once. Holds initially and after every transition. @throws {never} @throws {never} */
export function inv(current) { return M.inv(current); }
/** Story: Run one tick per worker at a time / Reserve each tick worker before starting its work (spec/backendLifecycle.md) @throws {never} @throws {never} */
export function backendAcceptsWork(s) { return M.backendAcceptsWork(s); }
/** Story: Run one tick per worker at a time / Reserve each tick worker before starting its work (spec/backendLifecycle.md) @throws {never} @throws {never} */
export function canReserveTick(s, tickKey) { return M.canReserveTick(s, tickKey); }
/** Story: Run one tick per worker at a time / Reserve each tick worker before starting its work (spec/backendLifecycle.md) @throws {never} @throws {never} */
export function reserveTick(s, tickKey) { return M.reserveTick(s, tickKey); }
/** Story: Run one tick per worker at a time / Reserve each tick worker before starting its work (spec/backendLifecycle.md) @throws {never} @throws {never} */
export function canReleaseTick(s, tickKey) { return M.canReleaseTick(s, tickKey); }
/** Story: Run one tick per worker at a time / Reserve each tick worker before starting its work (spec/backendLifecycle.md) @throws {never} @throws {never} */
export function releaseTick(s, tickKey) { return M.releaseTick(s, tickKey); }
/** Story: Run one tick per worker at a time / Reserve each tick worker before starting its work (spec/backendLifecycle.md) @throws {never} @throws {never} */
export function stepNewTicksRequireServing(before, via, after) { return M.stepNewTicksRequireServing(before, via, after); }
/** Story: Run one tick per worker at a time / A timer start records when tick monitoring began (spec/backendLifecycle.md) @throws {never} @throws {never} */
export function canStartTimer(s) { return M.canStartTimer(s); }
/** Story: Run one tick per worker at a time / A timer start records when tick monitoring began (spec/backendLifecycle.md) @throws {never} @throws {never} */
export function startTimer(s, at) { return M.startTimer(s, at); }
/** Story: Run one tick per worker at a time / A timer start records when tick monitoring began (spec/backendLifecycle.md) @throws {never} @throws {never} */
export function sometimesTimerStarts(s) { return M.sometimesTimerStarts(s); }
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export function canBeginShutdown(s) { return M.canBeginShutdown(s); }
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export function beginShutdown(s) { return M.beginShutdown(s); }
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export function canRecordListenerDrain(s) { return M.canRecordListenerDrain(s); }
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export function recordListenerDrain(s) { return M.recordListenerDrain(s); }
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export function ticksReleased(s) { return M.ticksReleased(s); }
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export function canSettleWorkDrain(s, timedOut) { return M.canSettleWorkDrain(s, timedOut); }
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export function settleWorkDrain(s, timedOut) { return M.settleWorkDrain(s, timedOut); }
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export function canRecordBackendClose(s) { return M.canRecordBackendClose(s); }
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export function recordBackendClose(s) { return M.recordBackendClose(s); }
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export function shutdownWasClean(s) { return M.shutdownWasClean(s); }
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export function stepDrainNeverReopens(before, after) { return M.stepDrainNeverReopens(before, after); }
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export function stepCleanDrainWaitsForListeners(before, after) { return M.stepCleanDrainWaitsForListeners(before, after); }
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export function stepCleanDrainHasNoTicks(before, after) { return M.stepCleanDrainHasNoTicks(before, after); }
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export function sometimesClosesCleanly(s) { return M.sometimesClosesCleanly(s); }
/** Story: Drain work before closing the backend / The grace period covers listener and work drain (spec/backendLifecycle.md) @throws {never} @throws {never} */
export function sometimesClosesAfterGrace(s) { return M.sometimesClosesAfterGrace(s); }
/** Do the rules allow this event in this state? @throws {never} @throws {never} */
export function enabled(current, event) { return M.enabled(current, event); }
/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} @throws {never} */
export function step(current, event) { return M.step(current, event); }
/** Turn an untrusted value into an event, or undefined if it is not one. Use it wherever events enter the program: the proofs assume whole numbers and plain data, and this is what makes that true. The result is a fresh copy with exactly the fields the event has, so nothing the caller keeps can change it afterwards. @throws {never} @throws {never} */
export function parseEvent(x) { return M.parseEvent(x); }
/** Turn an untrusted value, such as a state loaded from storage, into a state, or undefined if it is not one. It must have exactly the state's shape (no other fields, whole numbers within their declared bounds, sets that hold nothing twice, prototype-free maps) and satisfy every `always` rule. The result is a fresh copy, so nothing the caller keeps can change it afterwards. @throws {never} @throws {never} */
export function parseState(x) { return M.parseState(x); }
const snapshot_frozen_backendLifecycle = new WeakSet();
/** @throws {never} */
export function snapshot_backendLifecycle(value) {
    if (value === null || typeof value !== "object" || snapshot_frozen_backendLifecycle.has(value))
        return value;
    if (!Object.isFrozen(value))
        Object.freeze(value);
    snapshot_frozen_backendLifecycle.add(value);
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++)
            snapshot_backendLifecycle(value[i]);
    }
    else {
        for (const key of Object.keys(value))
            snapshot_backendLifecycle(value[key]);
    }
    return value;
}
function snapshot_copy_backendLifecycle(value, seen) {
    if (value === null || typeof value !== "object" || snapshot_frozen_backendLifecycle.has(value))
        return value;
    const existing = seen.get(value);
    if (existing !== undefined)
        return existing;
    if (Array.isArray(value)) {
        const copy = new Array(value.length);
        seen.set(value, copy);
        for (let i = 0; i < value.length; i++)
            copy[i] = snapshot_copy_backendLifecycle(value[i], seen);
        Object.freeze(copy);
        snapshot_frozen_backendLifecycle.add(copy);
        return copy;
    }
    const copy = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
    seen.set(value, copy);
    for (const key of Object.keys(value)) {
        const item = snapshot_copy_backendLifecycle(value[key], seen);
        if (key === "__proto__")
            Object.defineProperty(copy, key, { value: item, enumerable: true, configurable: true, writable: true });
        else
            copy[key] = item;
    }
    Object.freeze(copy);
    snapshot_frozen_backendLifecycle.add(copy);
    return copy;
}
/** @throws {never} */
export function snapshot_in_backendLifecycle(value) {
    if (value === null || typeof value !== "object" || snapshot_frozen_backendLifecycle.has(value))
        return value;
    if (!Array.isArray(value)) {
        const keys = Object.keys(value);
        let flat = true;
        for (const key of keys) {
            const item = value[key];
            if (item !== null && typeof item === "object" && !snapshot_frozen_backendLifecycle.has(item)) {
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
            snapshot_frozen_backendLifecycle.add(copy);
            return copy;
        }
    }
    return snapshot_copy_backendLifecycle(value, new WeakMap());
}
/** @throws {never} */
export function snapshot_cache_set_backendLifecycle(cache, key, raw, state) {
    cache.delete(key);
    cache.set(key, { raw, state });
    if (cache.size > 128) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined)
            cache.delete(oldest);
    }
}
/** @throws {never} */
export function adapter_prove_backendLifecycle(state, event) { return adapter_runtime.prove("backendLifecycle", state, event); }
/** @throws {never} */
export function adapter_stringify_backendLifecycle(value) { return JSON.stringify(value); }
