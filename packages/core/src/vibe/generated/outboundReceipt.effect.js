// Generated from spec/outboundReceipt.md via Vibestack and VibeLang. Run pnpm run spec:sync.
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { orDie } from "effect/Effect";
import { $schemaErrorMatcher, TaggedError } from "vibelang-runtime/internal";
import * as Effect_1 from "effect/Effect";
import * as runtime from "vibelang-runtime/internal";
import * as adapter_runtime from "./_machine.js";
import { adapter_rules, initial, inv, receiptRank, canRecordAcceptance, recordAcceptance, canApplyReceipt, applyReceipt, stepReceiptsDoNotRegress, lawDeliveredIgnoresFailure, keepScrubbedRecipientCount, lawFailedReceiptHasNoScrubbedRecipientCount, lawScrubbedRecipientCountRequiresOpenWindow, canHoldUnrecordedReceipt, holdUnrecordedReceipt, stepUnrecordedReceiptWaits, canConfirmNeverAdmitted, confirmNeverAdmitted, canExpireUnknown, expireUnknown, sometimesCanCheckUnknown, sometimesCanRead, canRecordProviderError, recordProviderError, lawAnUnknownResultDoesNotRetry, returnsPersonSlot, lawUncertainSendKeepsSlot, acceptanceRecordsSend, acceptanceEndsRow, lawFailedAcceptanceRecordsNoSend, lawReceiptOwnerEndsNonMemberRow, keepAcceptedRecipientCount, lawReceiptOwnerAcceptanceKeepsRecipientCount, lawFailedAcceptanceHasNoRecipientCount, gatewayReplyPhase, gatewayReceiptApplies, gatewayReplySendTime, lawExpiredReplySendsAtCollection, lawReplySendTimeNotAfterReceipt, lawLateUnknownReceiptKeepsExpiredReply, lawGatewayReceiptNeverChangesAFinalReply, lawLateFinalReceiptEndsAnExpiredReply, lawExpiredGatewayReplyKeepsSlot, enabled, step, parseEvent, parseState, snapshot_outboundReceipt, snapshot_in_outboundReceipt, snapshot_cache_set_outboundReceipt, adapter_prove_outboundReceipt, adapter_stringify_outboundReceipt } from "./outboundReceipt.effect.vibe.pure.js";
export { adapter_rules, initial, inv, receiptRank, canRecordAcceptance, recordAcceptance, canApplyReceipt, applyReceipt, stepReceiptsDoNotRegress, lawDeliveredIgnoresFailure, keepScrubbedRecipientCount, lawFailedReceiptHasNoScrubbedRecipientCount, lawScrubbedRecipientCountRequiresOpenWindow, canHoldUnrecordedReceipt, holdUnrecordedReceipt, stepUnrecordedReceiptWaits, canConfirmNeverAdmitted, confirmNeverAdmitted, canExpireUnknown, expireUnknown, sometimesCanCheckUnknown, sometimesCanRead, canRecordProviderError, recordProviderError, lawAnUnknownResultDoesNotRetry, returnsPersonSlot, lawUncertainSendKeepsSlot, acceptanceRecordsSend, acceptanceEndsRow, lawFailedAcceptanceRecordsNoSend, lawReceiptOwnerEndsNonMemberRow, keepAcceptedRecipientCount, lawReceiptOwnerAcceptanceKeepsRecipientCount, lawFailedAcceptanceHasNoRecipientCount, gatewayReplyPhase, gatewayReceiptApplies, gatewayReplySendTime, lawExpiredReplySendsAtCollection, lawReplySendTimeNotAfterReceipt, lawLateUnknownReceiptKeepsExpiredReply, lawGatewayReceiptNeverChangesAFinalReply, lawLateFinalReceiptEndsAnExpiredReply, lawExpiredGatewayReplyKeepsSlot, enabled, step, parseEvent, parseState };
import * as adapter_codec from "effect/Schema";
const adapter_schema_ReceiptPhase = adapter_codec.Literals(["Sending", "QueuedBeforeAcceptance", "ProviderAccepted", "ProviderSent", "ProviderDelivered", "ProviderRead", "ProviderFailed", "AcceptanceUnknown", "AcceptanceExpired", "RetryScheduled", "WaitingForReply", "ProviderBlocked", "OutsideReceipt"]);
const adapter_schema_ReceiptLifecycle = adapter_codec.Struct({ phase: adapter_schema_ReceiptPhase });
const adapter_schema_FailureKind = adapter_codec.Literals(["UnknownResult", "Retryable", "NeedReply", "BlockedNumber", "TerminalError"]);
const adapter_schema_ReturnsPersonSlotReceiptPhase = adapter_codec.Literals(["ProviderFailed", "ProviderBlocked"]);
const adapter_schema_Event = adapter_codec.Union([adapter_codec.Struct({ type: adapter_codec.Literal("recordAcceptance"), providerPhase: adapter_schema_ReceiptPhase }), adapter_codec.Struct({ type: adapter_codec.Literal("applyReceipt"), providerPhase: adapter_schema_ReceiptPhase }), adapter_codec.Struct({ type: adapter_codec.Literal("holdUnrecordedReceipt") }), adapter_codec.Struct({ type: adapter_codec.Literal("confirmNeverAdmitted"), neverAdmitted: adapter_codec.Boolean }), adapter_codec.Struct({ type: adapter_codec.Literal("expireUnknown"), pastLimit: adapter_codec.Boolean }), adapter_codec.Struct({ type: adapter_codec.Literal("recordProviderError"), failure: adapter_schema_FailureKind, hasAttemptsLeft: adapter_codec.Boolean })]);
/**
 * A Schema for each type of gen/outboundReceipt.ts, by the type's name: a value of that type as `parseEvent` and `parseState`
 * take one (whole numbers held exactly, sets that hold nothing twice), to decode, encode or generate. A state also
 * satisfies every `always` rule, which only `decodeState` checks.
 */
export const Schemas = { ReceiptPhase: adapter_schema_ReceiptPhase, ReceiptLifecycle: adapter_schema_ReceiptLifecycle, FailureKind: adapter_schema_FailureKind, ReturnsPersonSlotReceiptPhase: adapter_schema_ReturnsPersonSlotReceiptPhase, Event: adapter_schema_Event };
export const StandardSchemas = { ReceiptPhase: adapter_codec.toStandardSchemaV1(adapter_schema_ReceiptPhase), ReceiptLifecycle: adapter_codec.toStandardSchemaV1(adapter_schema_ReceiptLifecycle), FailureKind: adapter_codec.toStandardSchemaV1(adapter_schema_FailureKind), ReturnsPersonSlotReceiptPhase: adapter_codec.toStandardSchemaV1(adapter_schema_ReturnsPersonSlotReceiptPhase), Event: adapter_codec.toStandardSchemaV1(adapter_schema_Event) };
export const StandardJsonSchemas = { ReceiptPhase: adapter_codec.toStandardJSONSchemaV1(adapter_schema_ReceiptPhase), ReceiptLifecycle: adapter_codec.toStandardJSONSchemaV1(adapter_schema_ReceiptLifecycle), FailureKind: adapter_codec.toStandardJSONSchemaV1(adapter_schema_FailureKind), ReturnsPersonSlotReceiptPhase: adapter_codec.toStandardJSONSchemaV1(adapter_schema_ReturnsPersonSlotReceiptPhase), Event: adapter_codec.toStandardJSONSchemaV1(adapter_schema_Event) };
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import { PreventSchedulerYield } from "effect/References";
/** The rules do not allow this event in this state. */
export class Rejected extends TaggedError("Rejected") {
    static {
        $schemaErrorMatcher(this, "Rejected", true);
    }
}
/** An untrusted value that is not an event. */
export class NotAnEvent extends TaggedError("NotAnEvent") {
    static {
        $schemaErrorMatcher(this, "NotAnEvent", true);
    }
}
/** An untrusted value that is not a state satisfying every `always` rule. */
export class NotAState extends TaggedError("NotAState") {
    static {
        $schemaErrorMatcher(this, "NotAState", true);
    }
}
/** `parseEvent`, failing where it returns undefined. */
export function decodeEvent(input) {
    return Effect_1.gen(function* decodeEvent() {
        const event = parseEvent(input);
        if (event === undefined)
            return yield* Effect_1.fail(new NotAnEvent({ input }));
        return snapshot_outboundReceipt(event);
    });
}
/** `parseState`, failing where it returns undefined. */
export function decodeState(input) {
    return Effect_1.gen(function* decodeState() {
        const parsed = parseState(input);
        if (parsed === undefined)
            return yield* Effect_1.fail(new NotAState({ input }));
        return snapshot_outboundReceipt(parsed);
    });
}
/** `step`, failing where `enabled` refuses the event instead of leaving the state unchanged. What it returns proves the event was accepted. */
export function apply(current, event) {
    return Effect_1.gen(function* apply() {
        if (!enabled(current, event))
            return yield* Effect_1.fail(new Rejected({ event, state: current }));
        return adapter_prove_outboundReceipt(step(current, event), event);
    });
}
/** The state, and the one way to change it: an event the rules allow, applied before the next is looked at. */
export class Machine extends runtime.$service("thenetwork/spec/outboundReceipt.md#Machine") {
}
function snapshot_machine_outboundReceipt(load, keep, peek) {
    return Effect_1.gen(function* snapshot_machine_outboundReceipt() {
        const shown = yield* SubscriptionRef.make(snapshot_in_outboundReceipt(yield* load()));
        function send(event, isCurrent) {
            return Effect_1.gen(function* send() {
                const input = snapshot_in_outboundReceipt({ event });
                let completion_1 = runtime.$normal;
                yield* runtime.uninterruptible(Effect_1.fnUntraced(function* send$uninterruptible() {
                    {
                        completion_1 = { kind: "return", value: yield* SubscriptionRef.modifyEffect(shown, () => {
                                return Effect_1.gen(function* () {
                                    const current = snapshot_in_outboundReceipt(yield* orDie(load()));
                                    if (!enabled(current, input.event))
                                        return yield* Effect_1.fail(new Rejected({ ...input, state: current }));
                                    const next = snapshot_outboundReceipt(step(current, input.event));
                                    const nextState = next;
                                    const save = Effect_1.gen(function* save() {
                                        if (isCurrent && !isCurrent(current))
                                            return yield* Effect_1.fail(new Rejected({ ...input, state: current }));
                                        yield* keep(nextState);
                                    });
                                    yield* (isCurrent ? Effect.provideService(save, PreventSchedulerYield, true) : save);
                                    return [snapshot_outboundReceipt(adapter_prove_outboundReceipt(next, input.event)), nextState];
                                });
                            }) };
                        return completion_1.value;
                    }
                })());
                if (completion_1.kind === "return")
                    return completion_1.value;
            });
        }
        return {
            changes: SubscriptionRef.changes(shown),
            get() {
                return Effect_1.gen({ *"get"() { return snapshot_in_outboundReceipt(yield* orDie(peek())); } }["get"]);
            },
            send,
            receive(input) {
                return Effect_1.gen(function* receive() { return yield* send(yield* decodeEvent(input)); });
            }
        };
    });
}
/**
 * A Machine over a state kept elsewhere: `load` reads it and `keep` writes it. Each event is applied to what `load`
 * reads when it is sent, so that a state another writer kept since is stepped from, never written over, and the state
 * it leads to goes to `keep` before `send` returns. It fails as the first `load` does; where a later `load` fails
 * or `keep` dies, `send` dies and the state stays as it was. It never shares a state with its callers.
 */
export function machineOver(load, keep) {
    return Effect_1.gen(function* machineOver() {
        return yield* snapshot_machine_outboundReceipt(load, keep, load);
    });
}
/** A Machine in memory, from `initial` or a state `decodeState` returned. */
export function machine(start = initial) {
    return Layer.effect(Machine, Effect_1.gen(function* () {
        const kept = yield* Ref.make(start === initial ? snapshot_outboundReceipt(start) : snapshot_in_outboundReceipt(start));
        return yield* machineOver(() => Ref.get(kept), (next) => Ref.set(kept, next));
    }));
}
const snapshot_cache_outboundReceipt = new WeakMap();
/**
 * A Machine kept in the KeyValueStore under `key`, as JSON: each event is applied to what is stored there when it
 * is sent, read through `decodeState`, or to `start` where nothing is, so that a state another page or program
 * stored since is stepped from, never written over. What is stored and is not a state fails the layer with NotAState,
 * and a later `send` dies on it, so that it is never written over either. Each state an event leads to is stored
 * before `send` returns: where the store does not take it, `send` dies and the state stays as it was.
 */
export function stored(key, start = initial) {
    return Layer.effect(Machine, Effect_1.gen(function* () {
        const store = yield* KeyValueStore.KeyValueStore;
        const fallback = start === initial ? snapshot_outboundReceipt(start) : snapshot_in_outboundReceipt(start);
        let entries = snapshot_cache_outboundReceipt.get(store);
        if (entries === undefined) {
            entries = new Map();
            snapshot_cache_outboundReceipt.set(store, entries);
        }
        const cache = entries;
        let loadedRaw = undefined;
        function readEntry() {
            return Effect_1.gen(function* readEntry() {
                const found = yield* store.get(key);
                if (found === undefined) {
                    cache.delete(key);
                    return { raw: undefined, state: fallback };
                }
                const cached = cache.get(key);
                if (cached !== undefined && cached.raw === found) {
                    snapshot_cache_set_outboundReceipt(cache, key, found, cached.state);
                    return { raw: found, state: cached.state };
                }
                cache.delete(key);
                const parsed = adapter_runtime.readWireJson(found);
                if (parsed === undefined)
                    return yield* Effect_1.fail(new NotAState({ input: found }));
                const decoded = yield* decodeState(parsed);
                snapshot_cache_set_outboundReceipt(cache, key, found, decoded);
                return { raw: found, state: decoded };
            });
        }
        function load() {
            return Effect_1.gen(function* load() {
                const entry = yield* readEntry();
                loadedRaw = entry.raw;
                return entry.state;
            });
        }
        function peek() {
            return Effect_1.gen(function* peek() {
                return (yield* readEntry()).state;
            });
        }
        function keep(next) {
            return Effect_1.gen(function* keep() {
                const cached = cache.get(key);
                if (loadedRaw !== undefined && cached !== undefined && cached.raw === loadedRaw && Object.is(cached.state, next))
                    return;
                const raw = adapter_stringify_outboundReceipt(next);
                if (loadedRaw !== undefined && loadedRaw === raw) {
                    snapshot_cache_set_outboundReceipt(cache, key, raw, next);
                    return;
                }
                yield* orDie(store.set(key, raw));
                loadedRaw = raw;
                snapshot_cache_set_outboundReceipt(cache, key, raw, next);
            });
        }
        return yield* snapshot_machine_outboundReceipt(load, keep, peek);
    }));
}
