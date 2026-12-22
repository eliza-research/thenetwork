// Generated from .vibestack/packages/vibestack/src/machine.ts via Vibestack and VibeLang. Run pnpm run spec:sync.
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
export function wireInteger(token) {
    if (typeof token !== "string")
        return undefined;
    const match = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(token);
    if (!match)
        return undefined;
    const fraction = match[3] ?? "";
    const digits = (match[2] + fraction).replace(/^0+/, "");
    if (!digits.length)
        return 0;
    const shift = Number(match[4] ?? "0") - fraction.length;
    const width = digits.length + shift;
    if (width < 1 || width > 16 || !Number.isSafeInteger(width) || /[1-9]/.test(digits.slice(width)))
        return undefined;
    const n = Number(match[1] + digits.slice(0, width).padEnd(width, "0"));
    return Number.isSafeInteger(n) ? n : undefined;
}
/** @throws {never} */
export function readWireJson(text, maxBytes) {
    if (typeof text !== "string")
        return undefined;
    try {
        if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || text.length > maxBytes || new TextEncoder().encode(text).byteLength > maxBytes))
            return undefined;
        const keys = [];
        let negativeZero = false;
        for (let i = 0; i < text.length; i++) {
            const char = text[i];
            if (char === "{")
                keys.push(new Set());
            else if (char === "}")
                keys.pop();
            else if (char === '"') {
                const from = i;
                let escaped = false;
                while (++i < text.length && text[i] !== '"') {
                    if (text[i] === "\\") {
                        escaped = true;
                        i++;
                    }
                }
                let next = i + 1;
                while (next < text.length && /\s/.test(text[next]))
                    next++;
                if (text[next] !== ":")
                    continue;
                const key = escaped ? JSON.parse(text.slice(from, i + 1)) : text.slice(from + 1, i);
                const object = keys.at(-1);
                if (!object || object.has(key))
                    return undefined;
                object.add(key);
            }
            else if (char === "-" || char >= "0" && char <= "9") {
                const start = i;
                while (i + 1 < text.length && /[\d.eE+-]/.test(text[i + 1]))
                    i++;
                const n = wireInteger(text.slice(start, i + 1));
                if (n === undefined)
                    return undefined;
                if (n === 0 && char === "-")
                    negativeZero = true;
            }
        }
        return JSON.parse(text, negativeZero ? (_key, v) => v === 0 ? 0 : v : undefined);
    }
    catch {
        return undefined;
    }
}
export function eventBody(type, body, fields) {
    try {
        if (!body || typeof body !== "object" || Array.isArray(body))
            return undefined;
        if (new Set(fields).size !== fields.length)
            return undefined;
        const props = Object.getOwnPropertyDescriptors(body);
        if (Object.hasOwn(props, "type") || Object.hasOwn(props, "by") || Reflect.ownKeys(props).length !== fields.length)
            return undefined;
        const values = [];
        for (const name of fields) {
            const prop = Object.hasOwn(props, name) ? props[name] : undefined;
            if (!prop?.enumerable || !("value" in prop))
                return undefined;
            values.push([name, prop.value]);
        }
        return { ...Object.fromEntries(values), type };
    }
    catch {
        return undefined;
    }
}
/** @throws {never} */
export function requestEvent(type, body, parse) {
    try {
        if (!body || typeof body !== "object" || Array.isArray(body))
            return undefined;
        const keys = Object.keys(body);
        const input = eventBody(type, body, keys);
        const event = input && parse(input);
        if (!event || event.type !== type || !keys.every((key) => Object.hasOwn(event, key)))
            return undefined;
        return event;
    }
    catch {
        return undefined;
    }
}
