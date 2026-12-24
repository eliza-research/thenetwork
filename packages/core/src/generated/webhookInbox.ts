// GENERATED from spec/webhookInbox.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Handle my pending messages in order while prioritizing consent / Dedupe a received message and choose the next pending turn (spec/webhookInbox.md) */
export type ArrivalResult = "DrainSender" | "DuplicateWebhook";
/** Story: Handle my pending messages in order while prioritizing consent / Dedupe a received message and choose the next pending turn (spec/webhookInbox.md) */
export type QueueChoice = "QueueEmpty" | "RunCompliance" | "WaitForSignedTurn" | "RunOldest";
/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) */
export type WebhookPhase = "WebhookQueued" | "RunningWebhook" | "CompleteWebhook" | "CancelEarlier" | "WebhookDone" | "RetryWebhook" | "DropWebhook";
/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) */
export interface WebhookTurn { phase: WebhookPhase; attempts: number; stopCommand: boolean }
/** Story: Handle my pending messages in order while prioritizing consent / Report the received row's stored result after draining (spec/webhookInbox.md) */
export type WebhookAnswer = "StoredWebhookAnswer" | "StoredWebhookFailure" | "WaitForRetry";

/** One variant per transition in the spec. */
export type Event =
  | { type: "startWebhook"; attempts: number; stopCommand: boolean }
  | { type: "recordHandled" }
  | { type: "recordCompletion" }
  | { type: "recordFailure" };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/webhookInbox.md","transitions":{"startWebhook":"Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write","recordHandled":"Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write","recordCompletion":"Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write","recordFailure":"Story: Handle my pending messages in order while prioritizing consent / A failed STOP stays pending and other rows can exhaust their attempts"},"guards":{"startWebhook":"Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write","recordHandled":"Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write","recordCompletion":"Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write","recordFailure":"Story: Handle my pending messages in order while prioritizing consent / A failed STOP stays pending and other rows can exhaust their attempts"},"schemas":{"ArrivalResult":"Story: Handle my pending messages in order while prioritizing consent / Dedupe a received message and choose the next pending turn","QueueChoice":"Story: Handle my pending messages in order while prioritizing consent / Dedupe a received message and choose the next pending turn","WebhookPhase":"Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write","WebhookTurn":"Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write","WebhookAnswer":"Story: Handle my pending messages in order while prioritizing consent / Report the received row's stored result after draining"}};

/** Story: Handle my pending messages in order while prioritizing consent / Dedupe a received message and choose the next pending turn (spec/webhookInbox.md) */
export const webhookScanLimit: number = 50;
/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) */
export const initial: WebhookTurn = { phase: "WebhookQueued", attempts: 0, stopCommand: false };
/** Story: Handle my pending messages in order while prioritizing consent / A failed STOP stays pending and other rows can exhaust their attempts (spec/webhookInbox.md) */
export const webhookAttemptLimit: number = 5;

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: WebhookTurn): boolean {
  return alwaysStopNeverDropped(current);
}

/** Story: Handle my pending messages in order while prioritizing consent / Dedupe a received message and choose the next pending turn (spec/webhookInbox.md) @throws {never} */
//@ pure
export function webhookArrival(inserted: boolean): ArrivalResult {
  return inserted ? "DrainSender" : "DuplicateWebhook";
}

/** Story: Handle my pending messages in order while prioritizing consent / Dedupe a received message and choose the next pending turn (spec/webhookInbox.md) @throws {never} */
//@ pure
export function chooseWebhook(hasWaiting: boolean, complianceFound: boolean, signedTurnBlocks: boolean): QueueChoice {
  return !hasWaiting ? "QueueEmpty" : (complianceFound ? "RunCompliance" : (signedTurnBlocks ? "WaitForSignedTurn" : "RunOldest"));
}

/** Story: Handle my pending messages in order while prioritizing consent / Dedupe a received message and choose the next pending turn (spec/webhookInbox.md) @throws {never} */
//@ pure
export function lawComplianceGoesFirst(signedTurnBlocks: boolean): boolean {
  //@ ensures \result === true
  return chooseWebhook(true, true, signedTurnBlocks) === "RunCompliance";
}

/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} */
//@ pure
export function canStartWebhook(turn: WebhookTurn, attempts: number, stopCommand: boolean): boolean {
  return turn.phase === "WebhookQueued" && attempts >= 0 && (stopCommand || attempts < webhookAttemptLimit);
}

/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} */
//@ pure
export function startWebhook(turn: WebhookTurn, attempts: number, stopCommand: boolean): WebhookTurn {
  //@ ensures (inv(turn) && canStartWebhook(turn, attempts, stopCommand)) ==> alwaysStopNeverDropped(\result)
  //@ ensures (inv(turn) && canStartWebhook(turn, attempts, stopCommand)) ==> stepDoneRequiresCompletion(turn, "startWebhook", \result)
  return { phase: "RunningWebhook", attempts: attempts, stopCommand: stopCommand };
}

/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} */
//@ pure
export function canRecordHandled(turn: WebhookTurn): boolean {
  return turn.phase === "RunningWebhook";
}

/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} */
//@ pure
export function recordHandled(turn: WebhookTurn): WebhookTurn {
  //@ ensures (inv(turn) && canRecordHandled(turn)) ==> alwaysStopNeverDropped(\result)
  //@ ensures (inv(turn) && canRecordHandled(turn)) ==> stepDoneRequiresCompletion(turn, "recordHandled", \result)
  return { ...turn, phase: turn.stopCommand ? "CancelEarlier" : "CompleteWebhook" };
}

/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} */
//@ pure
export function canRecordCompletion(turn: WebhookTurn): boolean {
  return turn.phase === "CompleteWebhook" || turn.phase === "CancelEarlier";
}

/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} */
//@ pure
export function recordCompletion(turn: WebhookTurn): WebhookTurn {
  //@ ensures (inv(turn) && canRecordCompletion(turn)) ==> alwaysStopNeverDropped(\result)
  //@ ensures (inv(turn) && canRecordCompletion(turn)) ==> stepDoneRequiresCompletion(turn, "recordCompletion", \result)
  return { ...turn, phase: "WebhookDone" };
}

/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} */
//@ pure
export function stepDoneRequiresCompletion(before: WebhookTurn, via: string, after: WebhookTurn): boolean {
  return !(after.phase === "WebhookDone") || (via === "recordCompletion" && canRecordCompletion(before));
}

/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} */
//@ pure
export function sometimesCanCompleteWebhook(turn: WebhookTurn): boolean {
  return turn.phase === "WebhookDone";
}

/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} */
//@ pure
export function earlierWebhookCancellable(selectedTurn: boolean, compliance: boolean): boolean {
  return !selectedTurn && !compliance;
}

/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} */
//@ pure
export function lawNeverCancelCompliance(selectedTurn: boolean): boolean {
  //@ ensures \result === true
  return !earlierWebhookCancellable(selectedTurn, true);
}

/** Story: Handle my pending messages in order while prioritizing consent / A failed STOP stays pending and other rows can exhaust their attempts (spec/webhookInbox.md) @throws {never} */
//@ pure
export function canRecordFailure(turn: WebhookTurn): boolean {
  return turn.phase === "RunningWebhook" || canRecordCompletion(turn);
}

/** Story: Handle my pending messages in order while prioritizing consent / A failed STOP stays pending and other rows can exhaust their attempts (spec/webhookInbox.md) @throws {never} */
//@ pure
export function recordFailure(turn: WebhookTurn): WebhookTurn {
  //@ ensures (inv(turn) && canRecordFailure(turn)) ==> alwaysStopNeverDropped(\result)
  //@ ensures (inv(turn) && canRecordFailure(turn)) ==> stepDoneRequiresCompletion(turn, "recordFailure", \result)
  return { ...turn, attempts: exact_webhookInbox(turn.attempts + 1), phase: exact_webhookInbox(turn.attempts + 1) >= webhookAttemptLimit && !turn.stopCommand ? "DropWebhook" : "RetryWebhook" };
}

/** Story: Handle my pending messages in order while prioritizing consent / A failed STOP stays pending and other rows can exhaust their attempts (spec/webhookInbox.md) @throws {never} */
//@ pure
export function alwaysStopNeverDropped(turn: WebhookTurn): boolean {
  return !(turn.phase === "DropWebhook") || !turn.stopCommand;
}

/** Story: Handle my pending messages in order while prioritizing consent / A failed STOP stays pending and other rows can exhaust their attempts (spec/webhookInbox.md) @throws {never} */
//@ pure
export function lawStopNeverDrops(turn: WebhookTurn): boolean {
  //@ ensures \result === true
  return !turn.stopCommand || recordFailure(turn).phase === "RetryWebhook";
}

/** Story: Handle my pending messages in order while prioritizing consent / A failed STOP stays pending and other rows can exhaust their attempts (spec/webhookInbox.md) @throws {never} */
//@ pure
export function sometimesCanRetryWebhook(turn: WebhookTurn): boolean {
  return turn.phase === "RetryWebhook";
}

/** Story: Handle my pending messages in order while prioritizing consent / Report the received row's stored result after draining (spec/webhookInbox.md) @throws {never} */
//@ pure
export function webhookAnswer(done: boolean, failed: boolean): WebhookAnswer {
  return done ? "StoredWebhookAnswer" : (failed ? "StoredWebhookFailure" : "WaitForRetry");
}

function adapter_field_webhookInbox(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: WebhookTurn, event: Event): boolean {
  if (event.type === "startWebhook") return canStartWebhook(current, event.attempts, event.stopCommand);
  if (event.type === "recordHandled") return canRecordHandled(current);
  if (event.type === "recordCompletion") return canRecordCompletion(current);
  if (event.type === "recordFailure") return canRecordFailure(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: WebhookTurn, event: Event): WebhookTurn {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "startWebhook") return canStartWebhook(current, event.attempts, event.stopCommand) ? startWebhook(current, event.attempts, event.stopCommand) : current;
  if (event.type === "recordHandled") return canRecordHandled(current) ? recordHandled(current) : current;
  if (event.type === "recordCompletion") return canRecordCompletion(current) ? recordCompletion(current) : current;
  if (event.type === "recordFailure") return canRecordFailure(current) ? recordFailure(current) : current;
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
    if (type === "startWebhook") { const r0 = Object.hasOwn(raw, "attempts") ? raw["attempts"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "stopCommand") ? raw["stopCommand"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "startWebhook", attempts: p0, stopCommand: p1 }; }
    if (type === "recordHandled") return { type: "recordHandled" };
    if (type === "recordCompletion") return { type: "recordCompletion" };
    if (type === "recordFailure") return { type: "recordFailure" };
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
export function parseState(x: unknown): WebhookTurn | undefined {
  try {
    const parse_WebhookTurn = (v: unknown): WebhookTurn | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 3) return undefined; const f0_r0 = adapter_field_webhookInbox(o0, "phase"); const f0_v0 = (f0_r0 === "WebhookQueued" || f0_r0 === "RunningWebhook" || f0_r0 === "CompleteWebhook" || f0_r0 === "CancelEarlier" || f0_r0 === "WebhookDone" || f0_r0 === "RetryWebhook" || f0_r0 === "DropWebhook") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_webhookInbox(o0, "attempts"); const f0_v1 = typeof f0_r1 === "number" && Number.isSafeInteger(f0_r1) ? f0_r1 + 0 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_webhookInbox(o0, "stopCommand"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; return { phase: f0_v0, attempts: f0_v1, stopCommand: f0_v2 }; };
    const parsed: WebhookTurn | undefined = parse_WebhookTurn(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): WebhookTurn {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_webhookInbox(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}
