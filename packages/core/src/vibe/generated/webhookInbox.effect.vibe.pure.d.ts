// Generated from spec/webhookInbox.md via Vibestack and VibeLang. Run pnpm run spec:sync.
import * as adapter_runtime from "./_machine.ts";
import type { ArrivalResult, QueueChoice, WebhookTurn, WebhookAnswer, Event } from "./webhookInbox.ts";
/** @throws {never} */
export declare const adapter_rules: {
    readonly source: string;
    readonly transitions: Readonly<Record<string, string>>;
    readonly guards: Readonly<Record<string, string>>;
    readonly schemas: Readonly<Record<string, string>>;
};
/** Story: Handle my pending messages in order while prioritizing consent / Dedupe a received message and choose the next pending turn (spec/webhookInbox.md) @throws {never} */
export declare const webhookScanLimit: number;
/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} */
export declare const initial: WebhookTurn;
/** Story: Handle my pending messages in order while prioritizing consent / A failed STOP stays pending and other rows can exhaust their attempts (spec/webhookInbox.md) @throws {never} */
export declare const webhookAttemptLimit: number;
/** Every `always` rule at once. Holds initially and after every transition. @throws {never} @throws {never} */
export declare function inv(current: WebhookTurn): boolean;
/** Story: Handle my pending messages in order while prioritizing consent / Dedupe a received message and choose the next pending turn (spec/webhookInbox.md) @throws {never} @throws {never} */
export declare function webhookArrival(inserted: boolean): ArrivalResult;
/** Story: Handle my pending messages in order while prioritizing consent / Dedupe a received message and choose the next pending turn (spec/webhookInbox.md) @throws {never} @throws {never} */
export declare function chooseWebhook(hasWaiting: boolean, complianceFound: boolean, signedTurnBlocks: boolean): QueueChoice;
/** Story: Handle my pending messages in order while prioritizing consent / Dedupe a received message and choose the next pending turn (spec/webhookInbox.md) @throws {never} @throws {never} */
export declare function lawComplianceGoesFirst(signedTurnBlocks: boolean): boolean;
/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} @throws {never} */
export declare function canStartWebhook(turn: WebhookTurn, attempts: number, stopCommand: boolean): boolean;
/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} @throws {never} */
export declare function startWebhook(turn: WebhookTurn, attempts: number, stopCommand: boolean): WebhookTurn;
/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} @throws {never} */
export declare function canRecordHandled(turn: WebhookTurn): boolean;
/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} @throws {never} */
export declare function recordHandled(turn: WebhookTurn): WebhookTurn;
/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} @throws {never} */
export declare function canRecordCompletion(turn: WebhookTurn): boolean;
/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} @throws {never} */
export declare function recordCompletion(turn: WebhookTurn): WebhookTurn;
/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} @throws {never} */
export declare function stepDoneRequiresCompletion(before: WebhookTurn, via: string, after: WebhookTurn): boolean;
/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} @throws {never} */
export declare function sometimesCanCompleteWebhook(turn: WebhookTurn): boolean;
/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} @throws {never} */
export declare function earlierWebhookCancellable(selectedTurn: boolean, compliance: boolean): boolean;
/** Story: Handle my pending messages in order while prioritizing consent / Completing a STOP clears earlier ordinary rows in the same write (spec/webhookInbox.md) @throws {never} @throws {never} */
export declare function lawNeverCancelCompliance(selectedTurn: boolean): boolean;
/** Story: Handle my pending messages in order while prioritizing consent / A failed STOP stays pending and other rows can exhaust their attempts (spec/webhookInbox.md) @throws {never} @throws {never} */
export declare function canRecordFailure(turn: WebhookTurn): boolean;
/** Story: Handle my pending messages in order while prioritizing consent / A failed STOP stays pending and other rows can exhaust their attempts (spec/webhookInbox.md) @throws {never} @throws {never} */
export declare function recordFailure(turn: WebhookTurn): WebhookTurn;
/** Story: Handle my pending messages in order while prioritizing consent / A failed STOP stays pending and other rows can exhaust their attempts (spec/webhookInbox.md) @throws {never} @throws {never} */
export declare function alwaysStopNeverDropped(turn: WebhookTurn): boolean;
/** Story: Handle my pending messages in order while prioritizing consent / A failed STOP stays pending and other rows can exhaust their attempts (spec/webhookInbox.md) @throws {never} @throws {never} */
export declare function lawStopNeverDrops(turn: WebhookTurn): boolean;
/** Story: Handle my pending messages in order while prioritizing consent / A failed STOP stays pending and other rows can exhaust their attempts (spec/webhookInbox.md) @throws {never} @throws {never} */
export declare function sometimesCanRetryWebhook(turn: WebhookTurn): boolean;
/** Story: Handle my pending messages in order while prioritizing consent / Report the received row's stored result after draining (spec/webhookInbox.md) @throws {never} @throws {never} */
export declare function webhookAnswer(done: boolean, failed: boolean): WebhookAnswer;
/** Do the rules allow this event in this state? @throws {never} @throws {never} */
export declare function enabled(current: WebhookTurn, event: Event): boolean;
/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} @throws {never} */
export declare function step(current: WebhookTurn, event: Event): WebhookTurn;
/** Turn an untrusted value into an event, or undefined if it is not one. Use it wherever events enter the program: the proofs assume whole numbers and plain data, and this is what makes that true. The result is a fresh copy with exactly the fields the event has, so nothing the caller keeps can change it afterwards. @throws {never} @throws {never} */
export declare function parseEvent(x: unknown): Event | undefined;
/** Turn an untrusted value, such as a state loaded from storage, into a state, or undefined if it is not one. It must have exactly the state's shape (no other fields, whole numbers within their declared bounds, sets that hold nothing twice, prototype-free maps) and satisfy every `always` rule. The result is a fresh copy, so nothing the caller keeps can change it afterwards. @throws {never} @throws {never} */
export declare function parseState(x: unknown): WebhookTurn | undefined;
/** @throws {never} */
export declare function snapshot_webhookInbox<A>(value: A): A;
/** @throws {never} */
export declare function snapshot_in_webhookInbox<A>(value: A): A;
/** @throws {never} */
export declare function snapshot_cache_set_webhookInbox<S>(cache: Map<string, {
    readonly raw: string;
    readonly state: S;
}>, key: string, raw: string, state: S): void;
/** @throws {never} */
export declare function adapter_prove_webhookInbox<A, B extends {
    readonly type: string;
}>(state: A, event: B): adapter_runtime.Proven<A, "webhookInbox", B>;
/** @throws {never} */
export declare function adapter_stringify_webhookInbox(value: unknown): string;
