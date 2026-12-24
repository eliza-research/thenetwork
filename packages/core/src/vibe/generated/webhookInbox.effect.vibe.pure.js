// Generated from spec/webhookInbox.md via Vibestack and VibeLang. Run pnpm run spec:sync.
import * as M from "./webhookInbox.js";
import * as adapter_runtime from "./_machine.js";
/** @throws {never} */
export const adapter_rules = M.adapter_rules;
/** Story: Handle my pending messages in order while prioritizing consent / Dedupe a received message and choose the next pending turn (spec/webhookInbox.md) @throws {never} */
export const webhookScanLimit = M.webhookScanLimit;
/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} */
export const initial = M.initial;
/** Story: Handle my pending messages in order while prioritizing consent / A failed STOP stays pending and other rows can exhaust their attempts (spec/webhookInbox.md) @throws {never} */
export const webhookAttemptLimit = M.webhookAttemptLimit;
/** Every `always` rule at once. Holds initially and after every transition. @throws {never} @throws {never} */
export function inv(current) { return M.inv(current); }
/** Story: Handle my pending messages in order while prioritizing consent / Dedupe a received message and choose the next pending turn (spec/webhookInbox.md) @throws {never} @throws {never} */
export function webhookArrival(inserted) { return M.webhookArrival(inserted); }
/** Story: Handle my pending messages in order while prioritizing consent / Dedupe a received message and choose the next pending turn (spec/webhookInbox.md) @throws {never} @throws {never} */
export function chooseWebhook(hasWaiting, complianceFound, signedTurnBlocks) { return M.chooseWebhook(hasWaiting, complianceFound, signedTurnBlocks); }
/** Story: Handle my pending messages in order while prioritizing consent / Dedupe a received message and choose the next pending turn (spec/webhookInbox.md) @throws {never} @throws {never} */
export function lawComplianceGoesFirst(signedTurnBlocks) { return M.lawComplianceGoesFirst(signedTurnBlocks); }
/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} @throws {never} */
export function canStartWebhook(turn, attempts, stopCommand) { return M.canStartWebhook(turn, attempts, stopCommand); }
/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} @throws {never} */
export function startWebhook(turn, attempts, stopCommand) { return M.startWebhook(turn, attempts, stopCommand); }
/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} @throws {never} */
export function canRecordHandled(turn) { return M.canRecordHandled(turn); }
/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} @throws {never} */
export function recordHandled(turn) { return M.recordHandled(turn); }
/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} @throws {never} */
export function canRecordCompletion(turn) { return M.canRecordCompletion(turn); }
/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} @throws {never} */
export function recordCompletion(turn) { return M.recordCompletion(turn); }
/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} @throws {never} */
export function stepDoneRequiresCompletion(before, via, after) { return M.stepDoneRequiresCompletion(before, via, after); }
/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} @throws {never} */
export function sometimesCanCompleteWebhook(turn) { return M.sometimesCanCompleteWebhook(turn); }
/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} @throws {never} */
export function earlierWebhookCancellable(selectedTurn, compliance) { return M.earlierWebhookCancellable(selectedTurn, compliance); }
/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} @throws {never} */
export function lawNeverCancelCompliance(selectedTurn) { return M.lawNeverCancelCompliance(selectedTurn); }
/** Story: Handle my pending messages in order while prioritizing consent / A failed STOP stays pending and other rows can exhaust their attempts (spec/webhookInbox.md) @throws {never} @throws {never} */
export function canRecordFailure(turn) { return M.canRecordFailure(turn); }
/** Story: Handle my pending messages in order while prioritizing consent / A failed STOP stays pending and other rows can exhaust their attempts (spec/webhookInbox.md) @throws {never} @throws {never} */
export function recordFailure(turn) { return M.recordFailure(turn); }
/** Story: Handle my pending messages in order while prioritizing consent / A failed STOP stays pending and other rows can exhaust their attempts (spec/webhookInbox.md) @throws {never} @throws {never} */
export function alwaysStopNeverDropped(turn) { return M.alwaysStopNeverDropped(turn); }
/** Story: Handle my pending messages in order while prioritizing consent / A failed STOP stays pending and other rows can exhaust their attempts (spec/webhookInbox.md) @throws {never} @throws {never} */
export function lawStopNeverDrops(turn) { return M.lawStopNeverDrops(turn); }
/** Story: Handle my pending messages in order while prioritizing consent / A failed STOP stays pending and other rows can exhaust their attempts (spec/webhookInbox.md) @throws {never} @throws {never} */
export function sometimesCanRetryWebhook(turn) { return M.sometimesCanRetryWebhook(turn); }
/** Story: Handle my pending messages in order while prioritizing consent / Report the received row's stored result after draining (spec/webhookInbox.md) @throws {never} @throws {never} */
export function webhookAnswer(done, failed) { return M.webhookAnswer(done, failed); }
/** Do the rules allow this event in this state? @throws {never} @throws {never} */
export function enabled(current, event) { return M.enabled(current, event); }
/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} @throws {never} */
export function step(current, event) { return M.step(current, event); }
/** Turn an untrusted value into an event, or undefined if it is not one. Use it wherever events enter the program: the proofs assume whole numbers and plain data, and this is what makes that true. The result is a fresh copy with exactly the fields the event has, so nothing the caller keeps can change it afterwards. @throws {never} @throws {never} */
export function parseEvent(x) { return M.parseEvent(x); }
/** Turn an untrusted value, such as a state loaded from storage, into a state, or undefined if it is not one. It must have exactly the state's shape (no other fields, whole numbers within their declared bounds, sets that hold nothing twice, prototype-free maps) and satisfy every `always` rule. The result is a fresh copy, so nothing the caller keeps can change it afterwards. @throws {never} @throws {never} */
export function parseState(x) { return M.parseState(x); }
const snapshot_frozen_webhookInbox = new WeakSet();
/** @throws {never} */
export function snapshot_webhookInbox(value) {
    if (value === null || typeof value !== "object" || snapshot_frozen_webhookInbox.has(value))
        return value;
    if (!Object.isFrozen(value))
        Object.freeze(value);
    snapshot_frozen_webhookInbox.add(value);
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++)
            snapshot_webhookInbox(value[i]);
    }
    else {
        for (const key of Object.keys(value))
            snapshot_webhookInbox(value[key]);
    }
    return value;
}
function snapshot_copy_webhookInbox(value, seen) {
    if (value === null || typeof value !== "object" || snapshot_frozen_webhookInbox.has(value))
        return value;
    const existing = seen.get(value);
    if (existing !== undefined)
        return existing;
    if (Array.isArray(value)) {
        const copy = new Array(value.length);
        seen.set(value, copy);
        for (let i = 0; i < value.length; i++)
            copy[i] = snapshot_copy_webhookInbox(value[i], seen);
        Object.freeze(copy);
        snapshot_frozen_webhookInbox.add(copy);
        return copy;
    }
    const copy = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
    seen.set(value, copy);
    for (const key of Object.keys(value)) {
        const item = snapshot_copy_webhookInbox(value[key], seen);
        if (key === "__proto__")
            Object.defineProperty(copy, key, { value: item, enumerable: true, configurable: true, writable: true });
        else
            copy[key] = item;
    }
    Object.freeze(copy);
    snapshot_frozen_webhookInbox.add(copy);
    return copy;
}
/** @throws {never} */
export function snapshot_in_webhookInbox(value) {
    if (value === null || typeof value !== "object" || snapshot_frozen_webhookInbox.has(value))
        return value;
    if (!Array.isArray(value)) {
        const keys = Object.keys(value);
        let flat = true;
        for (const key of keys) {
            const item = value[key];
            if (item !== null && typeof item === "object" && !snapshot_frozen_webhookInbox.has(item)) {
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
            snapshot_frozen_webhookInbox.add(copy);
            return copy;
        }
    }
    return snapshot_copy_webhookInbox(value, new WeakMap());
}
/** @throws {never} */
export function snapshot_cache_set_webhookInbox(cache, key, raw, state) {
    cache.delete(key);
    cache.set(key, { raw, state });
    if (cache.size > 128) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined)
            cache.delete(oldest);
    }
}
/** @throws {never} */
export function adapter_prove_webhookInbox(state, event) { return adapter_runtime.prove("webhookInbox", state, event); }
/** @throws {never} */
export function adapter_stringify_webhookInbox(value) { return JSON.stringify(value); }
