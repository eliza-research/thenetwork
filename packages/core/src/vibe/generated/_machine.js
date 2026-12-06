// Generated from tools/vibestack/vibestack/machine.ts via Vibestack and VibeLang. Run pnpm run spec:sync.
const proofs = new WeakMap();
function cloneProven(state) {
    if (Array.isArray(state))
        return [...state];
    if (state instanceof Map)
        return new Map(state);
    if (state instanceof Set)
        return new Set(state);
    if (state instanceof Date)
        return new Date(state.getTime());
    if (ArrayBuffer.isView(state))
        return structuredClone(state);
    const proto = Object.getPrototypeOf(state);
    if (proto === Object.prototype || proto === null)
        return { ...state };
    return Object.assign(Object.create(proto), state);
}
/**
 * For generated code alone: records that `event` led `spec` to `state`, and returns the state as that proof. The state
 * is not changed or copied, unless another event already led to the same object, as a transition that returns its
 * state unchanged does; then the proof is a copy of it, so that the earlier proof keeps its own event.
 * @throws {never}
 */
export function prove(spec, state, event) {
    if (typeof state !== "object" || state === null)
        return state;
    const proven = !proofs.has(state) ? state : cloneProven(state);
    proofs.set(proven, { spec, event });
    return proven;
}
/**
 * The receipt of `effect` for the event `proof` was accepted with. Its type names that event's transition, so a
 * receipt for one step cannot be filed from the proof of another, nor from another machine's. A value that `send` or
 * `apply` did not return, which only a cast can pass off as one, is a defect.
 * @throws {never}
 */
export function fileReceipt(spec, effect, proof) {
    const found = proofs.get(proof);
    if (found?.spec !== spec)
        throw new TypeError(`a receipt for ${effect} of ${spec} needs what send or apply returned for the accepted event, unchanged`);
    return { spec, effect, step: found.event.type, event: found.event };
}
/**
 * The receipt of an effect the spec does not model: no transition stands behind it, and its type says so.
 * @throws {never}
 */
export function fileDebt(spec, effect) {
    return { spec, effect, step: null, event: null };
}
/**
 * For the host's sign-in alone, in a `*.auth.ts` or `*.auth.vibe` module: `by` is who the program established the
 * caller to be, from a session, a token or the service an event came through, never from what the caller sent.
 * @throws {never}
 */
export function authenticated(by) {
    return by;
}
