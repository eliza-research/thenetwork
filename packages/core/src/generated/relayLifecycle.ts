// GENERATED from spec/relayLifecycle.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Decide and deliver a selected relay item / A first decision blocks or admits an item (spec/relayLifecycle.md) */
export type RelayPhase = "AwaitingVerdict" | "Blocked" | "ReadyToSend" | "Sent" | "Deferred" | "SendRefused";
/** Story: Decide and deliver a selected relay item / A first decision blocks or admits an item (spec/relayLifecycle.md) */
export type DeliveryResult = "Delivered" | "Queued" | "Refused";
/** Story: Decide and deliver a selected relay item / A first decision blocks or admits an item (spec/relayLifecycle.md) */
export type RelayVerdict = "Pass" | "Block";
/** Story: Decide and deliver a selected relay item / A first decision blocks or admits an item (spec/relayLifecycle.md) */
export interface RelayLifecycle { phase: RelayPhase; cleared: boolean }

/** One variant per transition in the spec. */
export type Event =
  | { type: "recordVerdict"; verdict: RelayVerdict }
  | { type: "recordDelivery"; delivery: DeliveryResult };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/relayLifecycle.md","transitions":{"recordVerdict":"Story: Decide and deliver a selected relay item / A first decision blocks or admits an item","recordDelivery":"Story: Decide and deliver a selected relay item / The send path determines the result of an admitted item"},"guards":{"recordVerdict":"Story: Decide and deliver a selected relay item / A first decision blocks or admits an item","recordDelivery":"Story: Decide and deliver a selected relay item / The send path determines the result of an admitted item"},"schemas":{"RelayPhase":"Story: Decide and deliver a selected relay item / A first decision blocks or admits an item","DeliveryResult":"Story: Decide and deliver a selected relay item / A first decision blocks or admits an item","RelayVerdict":"Story: Decide and deliver a selected relay item / A first decision blocks or admits an item","RelayLifecycle":"Story: Decide and deliver a selected relay item / A first decision blocks or admits an item"}};

/** Story: Decide and deliver a selected relay item / A first decision blocks or admits an item (spec/relayLifecycle.md) */
export const initial: RelayLifecycle = { phase: "AwaitingVerdict", cleared: false };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: RelayLifecycle): boolean {
  return alwaysClearedExactlyAfterAPass(current);
}

/** Story: Decide and deliver a selected relay item / A first decision blocks or admits an item (spec/relayLifecycle.md) @throws {never} */
//@ pure
export function canRecordVerdict(relay: RelayLifecycle): boolean {
  return relay.phase === "AwaitingVerdict";
}

/** Story: Decide and deliver a selected relay item / A first decision blocks or admits an item (spec/relayLifecycle.md) @throws {never} */
//@ pure
export function recordVerdict(relay: RelayLifecycle, verdict: RelayVerdict): RelayLifecycle {
  //@ ensures (inv(relay) && canRecordVerdict(relay)) ==> alwaysClearedExactlyAfterAPass(\result)
  //@ ensures (inv(relay) && canRecordVerdict(relay)) ==> stepABlockedItemStaysBlocked(relay, \result)
  return verdict === "Pass" ? ({ phase: "ReadyToSend", cleared: true } as RelayLifecycle) : ({ phase: "Blocked", cleared: false } as RelayLifecycle);
}

/** Story: Decide and deliver a selected relay item / A first decision blocks or admits an item (spec/relayLifecycle.md) @throws {never} */
//@ pure
export function alwaysClearedExactlyAfterAPass(relay: RelayLifecycle): boolean {
  return relay.cleared === (relay.phase === "ReadyToSend" || relay.phase === "Sent" || relay.phase === "Deferred" || relay.phase === "SendRefused");
}

/** Story: Decide and deliver a selected relay item / A first decision blocks or admits an item (spec/relayLifecycle.md) @throws {never} */
//@ pure
export function stepABlockedItemStaysBlocked(before: RelayLifecycle, after: RelayLifecycle): boolean {
  return !(before.phase === "Blocked") || after.phase === "Blocked";
}

/** Story: Decide and deliver a selected relay item / A first decision blocks or admits an item (spec/relayLifecycle.md) @throws {never} */
//@ pure
export function sometimesBlocked(relay: RelayLifecycle): boolean {
  return relay.phase === "Blocked";
}

/** Story: Decide and deliver a selected relay item / The send path determines the result of an admitted item (spec/relayLifecycle.md) @throws {never} */
//@ pure
export function canRecordDelivery(relay: RelayLifecycle): boolean {
  return relay.phase === "ReadyToSend";
}

/** Story: Decide and deliver a selected relay item / The send path determines the result of an admitted item (spec/relayLifecycle.md) @throws {never} */
//@ pure
export function recordDelivery(relay: RelayLifecycle, delivery: DeliveryResult): RelayLifecycle {
  //@ ensures (inv(relay) && canRecordDelivery(relay)) ==> alwaysClearedExactlyAfterAPass(\result)
  //@ ensures (inv(relay) && canRecordDelivery(relay)) ==> stepABlockedItemStaysBlocked(relay, \result)
  return { ...relay, phase: delivery === "Delivered" ? "Sent" : (delivery === "Queued" ? "Deferred" : "SendRefused") };
}

/** Story: Decide and deliver a selected relay item / The send path determines the result of an admitted item (spec/relayLifecycle.md) @throws {never} */
//@ pure
export function sometimesDeliveryWaits(relay: RelayLifecycle): boolean {
  return relay.phase === "Deferred";
}

/** Story: Decide and deliver a selected relay item / The send path determines the result of an admitted item (spec/relayLifecycle.md) @throws {never} */
//@ pure
export function sometimesSent(relay: RelayLifecycle): boolean {
  return relay.phase === "Sent";
}

function adapter_field_relayLifecycle(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: RelayLifecycle, event: Event): boolean {
  if (event.type === "recordVerdict") return canRecordVerdict(current);
  if (event.type === "recordDelivery") return canRecordDelivery(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: RelayLifecycle, event: Event): RelayLifecycle {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "recordVerdict") return canRecordVerdict(current) ? recordVerdict(current, event.verdict) : current;
  if (event.type === "recordDelivery") return canRecordDelivery(current) ? recordDelivery(current, event.delivery) : current;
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
    if (type === "recordVerdict") { const r0 = Object.hasOwn(raw, "verdict") ? raw["verdict"] : undefined; const p0 = (r0 === "Pass" || r0 === "Block") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "recordVerdict", verdict: p0 }; }
    if (type === "recordDelivery") { const r0 = Object.hasOwn(raw, "delivery") ? raw["delivery"] : undefined; const p0 = (r0 === "Delivered" || r0 === "Queued" || r0 === "Refused") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "recordDelivery", delivery: p0 }; }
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
export function parseState(x: unknown): RelayLifecycle | undefined {
  try {
    const parse_RelayLifecycle = (v: unknown): RelayLifecycle | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 2) return undefined; const f0_r0 = adapter_field_relayLifecycle(o0, "phase"); const f0_v0 = (f0_r0 === "AwaitingVerdict" || f0_r0 === "Blocked" || f0_r0 === "ReadyToSend" || f0_r0 === "Sent" || f0_r0 === "Deferred" || f0_r0 === "SendRefused") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_relayLifecycle(o0, "cleared"); const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; return { phase: f0_v0, cleared: f0_v1 }; };
    const parsed: RelayLifecycle | undefined = parse_RelayLifecycle(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): RelayLifecycle {
  //@ ensures inv(\result)
  return initial;
}
