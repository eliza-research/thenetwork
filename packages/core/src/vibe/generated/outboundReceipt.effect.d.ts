// Generated from spec/outboundReceipt.md via Vibestack and VibeLang. Run pnpm run spec:sync.
import { Context, Effect, Layer, Stream } from "effect";
export type * from "./outboundReceipt.ts";
import type * as T from "./outboundReceipt.ts";
import * as adapter_runtime from "./_machine.ts";
import { adapter_rules, initial, inv, receiptRank, canRecordAcceptance, recordAcceptance, canApplyReceipt, applyReceipt, stepReceiptsDoNotRegress, lawDeliveredIgnoresFailure, keepScrubbedRecipientCount, lawFailedReceiptHasNoScrubbedRecipientCount, lawScrubbedRecipientCountRequiresOpenWindow, canHoldUnrecordedReceipt, holdUnrecordedReceipt, stepUnrecordedReceiptWaits, canConfirmNeverAdmitted, confirmNeverAdmitted, canExpireUnknown, expireUnknown, sometimesCanCheckUnknown, sometimesCanRead, canRecordProviderError, recordProviderError, lawAnUnknownResultDoesNotRetry, returnsPersonSlot, lawUncertainSendKeepsSlot, acceptanceRecordsSend, acceptanceEndsRow, lawFailedAcceptanceRecordsNoSend, lawReceiptOwnerEndsNonMemberRow, keepAcceptedRecipientCount, lawReceiptOwnerAcceptanceKeepsRecipientCount, lawFailedAcceptanceHasNoRecipientCount, gatewayReplyPhase, gatewayReceiptApplies, gatewayReplySendTime, lawExpiredReplySendsAtCollection, lawReplySendTimeNotAfterReceipt, lawLateUnknownReceiptKeepsExpiredReply, lawGatewayReceiptNeverChangesAFinalReply, lawLateFinalReceiptEndsAnExpiredReply, lawExpiredGatewayReplyKeepsSlot, enabled, step, parseEvent, parseState } from "./outboundReceipt.effect.vibe.pure.js";
export { adapter_rules, initial, inv, receiptRank, canRecordAcceptance, recordAcceptance, canApplyReceipt, applyReceipt, stepReceiptsDoNotRegress, lawDeliveredIgnoresFailure, keepScrubbedRecipientCount, lawFailedReceiptHasNoScrubbedRecipientCount, lawScrubbedRecipientCountRequiresOpenWindow, canHoldUnrecordedReceipt, holdUnrecordedReceipt, stepUnrecordedReceiptWaits, canConfirmNeverAdmitted, confirmNeverAdmitted, canExpireUnknown, expireUnknown, sometimesCanCheckUnknown, sometimesCanRead, canRecordProviderError, recordProviderError, lawAnUnknownResultDoesNotRetry, returnsPersonSlot, lawUncertainSendKeepsSlot, acceptanceRecordsSend, acceptanceEndsRow, lawFailedAcceptanceRecordsNoSend, lawReceiptOwnerEndsNonMemberRow, keepAcceptedRecipientCount, lawReceiptOwnerAcceptanceKeepsRecipientCount, lawFailedAcceptanceHasNoRecipientCount, gatewayReplyPhase, gatewayReceiptApplies, gatewayReplySendTime, lawExpiredReplySendsAtCollection, lawReplySendTimeNotAfterReceipt, lawLateUnknownReceiptKeepsExpiredReply, lawGatewayReceiptNeverChangesAFinalReply, lawLateFinalReceiptEndsAnExpiredReply, lawExpiredGatewayReplyKeepsSlot, enabled, step, parseEvent, parseState };
import * as adapter_codec from "effect/Schema";
/**
 * A Schema for each type of gen/outboundReceipt.ts, by the type's name: a value of that type as `parseEvent` and `parseState`
 * take one (whole numbers held exactly, sets that hold nothing twice), to decode, encode or generate. A state also
 * satisfies every `always` rule, which only `decodeState` checks.
 */
export declare const Schemas: {
    ReceiptPhase: adapter_codec.Codec<T.ReceiptPhase, T.ReceiptPhase, never, never>;
    ReceiptLifecycle: adapter_codec.Codec<T.ReceiptLifecycle, T.ReceiptLifecycle, never, never>;
    FailureKind: adapter_codec.Codec<T.FailureKind, T.FailureKind, never, never>;
    ReturnsPersonSlotReceiptPhase: adapter_codec.Codec<T.ReturnsPersonSlotReceiptPhase, T.ReturnsPersonSlotReceiptPhase, never, never>;
    Event: adapter_codec.Codec<T.Event, T.Event, never, never>;
};
export declare const StandardSchemas: {
    readonly ReceiptPhase: import("effect/StandardSchema").StandardSchemaV1<T.ReceiptPhase, T.ReceiptPhase> & adapter_codec.Codec<T.ReceiptPhase, T.ReceiptPhase, never, never>;
    readonly ReceiptLifecycle: import("effect/StandardSchema").StandardSchemaV1<T.ReceiptLifecycle, T.ReceiptLifecycle> & adapter_codec.Codec<T.ReceiptLifecycle, T.ReceiptLifecycle, never, never>;
    readonly FailureKind: import("effect/StandardSchema").StandardSchemaV1<T.FailureKind, T.FailureKind> & adapter_codec.Codec<T.FailureKind, T.FailureKind, never, never>;
    readonly ReturnsPersonSlotReceiptPhase: import("effect/StandardSchema").StandardSchemaV1<T.ReturnsPersonSlotReceiptPhase, T.ReturnsPersonSlotReceiptPhase> & adapter_codec.Codec<T.ReturnsPersonSlotReceiptPhase, T.ReturnsPersonSlotReceiptPhase, never, never>;
    readonly Event: import("effect/StandardSchema").StandardSchemaV1<T.Event, T.Event> & adapter_codec.Codec<T.Event, T.Event, never, never>;
};
export declare const StandardJsonSchemas: {
    readonly ReceiptPhase: import("effect/StandardSchema").StandardJSONSchemaV1<T.ReceiptPhase, T.ReceiptPhase> & adapter_codec.Codec<T.ReceiptPhase, T.ReceiptPhase, never, never>;
    readonly ReceiptLifecycle: import("effect/StandardSchema").StandardJSONSchemaV1<T.ReceiptLifecycle, T.ReceiptLifecycle> & adapter_codec.Codec<T.ReceiptLifecycle, T.ReceiptLifecycle, never, never>;
    readonly FailureKind: import("effect/StandardSchema").StandardJSONSchemaV1<T.FailureKind, T.FailureKind> & adapter_codec.Codec<T.FailureKind, T.FailureKind, never, never>;
    readonly ReturnsPersonSlotReceiptPhase: import("effect/StandardSchema").StandardJSONSchemaV1<T.ReturnsPersonSlotReceiptPhase, T.ReturnsPersonSlotReceiptPhase> & adapter_codec.Codec<T.ReturnsPersonSlotReceiptPhase, T.ReturnsPersonSlotReceiptPhase, never, never>;
    readonly Event: import("effect/StandardSchema").StandardJSONSchemaV1<T.Event, T.Event> & adapter_codec.Codec<T.Event, T.Event, never, never>;
};
import * as KeyValueStore from "effect/persistence/KeyValueStore";
declare const Rejected_base: new <A extends Record<string, any> = {}>(args: import("effect/Types").VoidIfEmpty<{ readonly [P in keyof A as P extends "_tag" ? never : P]: A[P]; }>) => import("effect/Cause").YieldableError & {
    readonly _tag: "Rejected";
} & Readonly<A>;
/** The rules do not allow this event in this state. */
export declare class Rejected extends Rejected_base<{
    readonly event: T.Event;
    readonly state: T.ReceiptLifecycle;
}> {
}
declare const NotAnEvent_base: new <A extends Record<string, any> = {}>(args: import("effect/Types").VoidIfEmpty<{ readonly [P in keyof A as P extends "_tag" ? never : P]: A[P]; }>) => import("effect/Cause").YieldableError & {
    readonly _tag: "NotAnEvent";
} & Readonly<A>;
/** An untrusted value that is not an event. */
export declare class NotAnEvent extends NotAnEvent_base<{
    readonly input: unknown;
}> {
}
declare const NotAState_base: new <A extends Record<string, any> = {}>(args: import("effect/Types").VoidIfEmpty<{ readonly [P in keyof A as P extends "_tag" ? never : P]: A[P]; }>) => import("effect/Cause").YieldableError & {
    readonly _tag: "NotAState";
} & Readonly<A>;
/** An untrusted value that is not a state satisfying every `always` rule. */
export declare class NotAState extends NotAState_base<{
    readonly input: unknown;
}> {
}
/** `parseEvent`, failing where it returns undefined. */
export declare function decodeEvent(input: unknown): Effect.Effect<T.Event, NotAnEvent>;
/** `parseState`, failing where it returns undefined. */
export declare function decodeState(input: unknown): Effect.Effect<T.ReceiptLifecycle, NotAState>;
/** `step`, failing where `enabled` refuses the event instead of leaving the state unchanged. What it returns proves the event was accepted. */
export declare function apply<E extends T.Event>(current: T.ReceiptLifecycle, event: E): Effect.Effect<adapter_runtime.Proven<T.ReceiptLifecycle, "outboundReceipt", E>, Rejected>;
type Machine_shape = {
    /** The state the Machine was made with, or the last one an event sent to it led to; then each one an event sent to it leads to. */
    readonly changes: Stream.Stream<T.ReceiptLifecycle>;
    /** The state as it is kept now. */
    get(): Effect.Effect<T.ReceiptLifecycle>;
    /** An event already parsed. An optional source check runs under the writer immediately before saving. A value from outside goes through `receive`. */
    send<E extends T.Event>(event: E, isCurrent?: 
    /** @throws {never} */
    (state: T.ReceiptLifecycle) => boolean): Effect.Effect<adapter_runtime.Proven<T.ReceiptLifecycle, "outboundReceipt", E>, Rejected>;
    receive(input: unknown): Effect.Effect<adapter_runtime.Proven<T.ReceiptLifecycle, "outboundReceipt", T.Event>, NotAnEvent | Rejected>;
};
declare const Machine_base: Context.ServiceClass<Machine, "thenetwork/spec/outboundReceipt.md#Machine", Machine_shape>;
/** The state, and the one way to change it: an event the rules allow, applied before the next is looked at. */
export declare class Machine extends Machine_base {
}
export declare namespace Machine {
    type Shape = Machine_shape;
}
/**
 * A Machine over a state kept elsewhere: `load` reads it and `keep` writes it. Each event is applied to what `load`
 * reads when it is sent, so that a state another writer kept since is stepped from, never written over, and the state
 * it leads to goes to `keep` before `send` returns. It fails as the first `load` does; where a later `load` fails
 * or `keep` dies, `send` dies and the state stays as it was. It never shares a state with its callers.
 */
export declare function machineOver<E>(load: () => Effect.Effect<T.ReceiptLifecycle, E>, keep: (next: T.ReceiptLifecycle) => Effect.Effect<void>): Effect.Effect<Machine.Shape, E>;
/** A Machine in memory, from `initial` or a state `decodeState` returned. */
export declare function machine(start?: T.ReceiptLifecycle): Layer.Layer<Machine, never, never>;
/**
 * A Machine kept in the KeyValueStore under `key`, as JSON: each event is applied to what is stored there when it
 * is sent, read through `decodeState`, or to `start` where nothing is, so that a state another page or program
 * stored since is stepped from, never written over. What is stored and is not a state fails the layer with NotAState,
 * and a later `send` dies on it, so that it is never written over either. Each state an event leads to is stored
 * before `send` returns: where the store does not take it, `send` dies and the state stays as it was.
 */
export declare function stored(key: string, start?: T.ReceiptLifecycle): Layer.Layer<Machine, KeyValueStore.KeyValueStoreError | NotAState, KeyValueStore.KeyValueStore>;
