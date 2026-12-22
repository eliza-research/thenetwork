// Generated from spec/backendHealth.md via Vibestack and VibeLang. Run pnpm run spec:sync.
import * as M from "./backendHealth.js";
import * as adapter_runtime from "./_machine.js";
/** @throws {never} */
export const adapter_rules = M.adapter_rules;
/** Story: Tell operators when a backend cannot serve / Admit the check before reading the database (spec/backendHealth.md) @throws {never} */
export const initial = M.initial;
/** Every `always` rule at once. Holds initially and after every transition. @throws {never} @throws {never} */
export function inv(current) { return M.inv(current); }
/** Story: Tell operators when a backend cannot serve / Admit the check before reading the database (spec/backendHealth.md) @throws {never} @throws {never} */
export function reportsStatus(s, status) { return M.reportsStatus(s, status); }
/** Story: Tell operators when a backend cannot serve / Admit the check before reading the database (spec/backendHealth.md) @throws {never} @throws {never} */
export function canCheckAdmission(s) { return M.canCheckAdmission(s); }
/** Story: Tell operators when a backend cannot serve / Admit the check before reading the database (spec/backendHealth.md) @throws {never} @throws {never} */
export function checkAdmission(s, serving) { return M.checkAdmission(s, serving); }
/** Story: Tell operators when a backend cannot serve / Read tick lateness only after a successful database ping (spec/backendHealth.md) @throws {never} @throws {never} */
export function canCheckDatabase(s) { return M.canCheckDatabase(s); }
/** Story: Tell operators when a backend cannot serve / Read tick lateness only after a successful database ping (spec/backendHealth.md) @throws {never} @throws {never} */
export function checkDatabase(s, reachable) { return M.checkDatabase(s, reachable); }
/** Story: Tell operators when a backend cannot serve / Read tick lateness only after a successful database ping (spec/backendHealth.md) @throws {never} @throws {never} */
export function canCheckTicks(s) { return M.canCheckTicks(s); }
/** Story: Tell operators when a backend cannot serve / Read tick lateness only after a successful database ping (spec/backendHealth.md) @throws {never} @throws {never} */
export function checkTicks(s, late) { return M.checkTicks(s, late); }
/** Story: Tell operators when a backend cannot serve / Read tick lateness only after a successful database ping (spec/backendHealth.md) @throws {never} @throws {never} */
export function stepReportIsFinal(before, after) { return M.stepReportIsFinal(before, after); }
/** Story: Tell operators when a backend cannot serve / Read tick lateness only after a successful database ping (spec/backendHealth.md) @throws {never} @throws {never} */
export function sometimesReportsReady(s) { return M.sometimesReportsReady(s); }
/** Story: Tell operators when a backend cannot serve / Read tick lateness only after a successful database ping (spec/backendHealth.md) @throws {never} @throws {never} */
export function sometimesReportsDraining(s) { return M.sometimesReportsDraining(s); }
/** Story: Tell operators when a backend cannot serve / Read tick lateness only after a successful database ping (spec/backendHealth.md) @throws {never} @throws {never} */
export function sometimesReportsDatabaseDown(s) { return M.sometimesReportsDatabaseDown(s); }
/** Story: Tell operators when a backend cannot serve / Read tick lateness only after a successful database ping (spec/backendHealth.md) @throws {never} @throws {never} */
export function sometimesReportsLateTick(s) { return M.sometimesReportsLateTick(s); }
/** Do the rules allow this event in this state? @throws {never} @throws {never} */
export function enabled(current, event) { return M.enabled(current, event); }
/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} @throws {never} */
export function step(current, event) { return M.step(current, event); }
/** Turn an untrusted value into an event, or undefined if it is not one. Use it wherever events enter the program: the proofs assume whole numbers and plain data, and this is what makes that true. The result is a fresh copy with exactly the fields the event has, so nothing the caller keeps can change it afterwards. @throws {never} @throws {never} */
export function parseEvent(x) { return M.parseEvent(x); }
/** Turn an untrusted value, such as a state loaded from storage, into a state, or undefined if it is not one. It must have exactly the state's shape (no other fields, whole numbers within their declared bounds, sets that hold nothing twice, prototype-free maps) and satisfy every `always` rule. The result is a fresh copy, so nothing the caller keeps can change it afterwards. @throws {never} @throws {never} */
export function parseState(x) { return M.parseState(x); }
const snapshot_frozen_backendHealth = new WeakSet();
/** @throws {never} */
export function snapshot_backendHealth(value) {
    if (value === null || typeof value !== "object" || snapshot_frozen_backendHealth.has(value))
        return value;
    if (!Object.isFrozen(value))
        Object.freeze(value);
    snapshot_frozen_backendHealth.add(value);
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++)
            snapshot_backendHealth(value[i]);
    }
    else {
        for (const key of Object.keys(value))
            snapshot_backendHealth(value[key]);
    }
    return value;
}
function snapshot_copy_backendHealth(value, seen) {
    if (value === null || typeof value !== "object" || snapshot_frozen_backendHealth.has(value))
        return value;
    const existing = seen.get(value);
    if (existing !== undefined)
        return existing;
    if (Array.isArray(value)) {
        const copy = new Array(value.length);
        seen.set(value, copy);
        for (let i = 0; i < value.length; i++)
            copy[i] = snapshot_copy_backendHealth(value[i], seen);
        Object.freeze(copy);
        snapshot_frozen_backendHealth.add(copy);
        return copy;
    }
    const copy = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
    seen.set(value, copy);
    for (const key of Object.keys(value)) {
        const item = snapshot_copy_backendHealth(value[key], seen);
        if (key === "__proto__")
            Object.defineProperty(copy, key, { value: item, enumerable: true, configurable: true, writable: true });
        else
            copy[key] = item;
    }
    Object.freeze(copy);
    snapshot_frozen_backendHealth.add(copy);
    return copy;
}
/** @throws {never} */
export function snapshot_in_backendHealth(value) {
    if (value === null || typeof value !== "object" || snapshot_frozen_backendHealth.has(value))
        return value;
    if (!Array.isArray(value)) {
        const keys = Object.keys(value);
        let flat = true;
        for (const key of keys) {
            const item = value[key];
            if (item !== null && typeof item === "object" && !snapshot_frozen_backendHealth.has(item)) {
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
            snapshot_frozen_backendHealth.add(copy);
            return copy;
        }
    }
    return snapshot_copy_backendHealth(value, new WeakMap());
}
/** @throws {never} */
export function snapshot_cache_set_backendHealth(cache, key, raw, state) {
    cache.delete(key);
    cache.set(key, { raw, state });
    if (cache.size > 128) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined)
            cache.delete(oldest);
    }
}
/** @throws {never} */
export function adapter_prove_backendHealth(state, event) { return adapter_runtime.prove("backendHealth", state, event); }
/** @throws {never} */
export function adapter_stringify_backendHealth(value) { return JSON.stringify(value); }
