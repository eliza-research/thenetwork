// Generated from spec/turnReceipt.md via Vibestack and VibeLang. Run pnpm run spec:sync.
import * as adapter_runtime from "./_machine.ts";
import type { TurnReceipt, Event } from "./turnReceipt.ts";
/** @throws {never} */
export declare const adapter_rules: {
    readonly source: string;
    readonly transitions: Readonly<Record<string, string>>;
    readonly guards: Readonly<Record<string, string>>;
    readonly schemas: Readonly<Record<string, string>>;
};
/** Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority (spec/turnReceipt.md) @throws {never} */
export declare const initial: TurnReceipt;
/** Every `always` rule at once. Holds initially and after every transition. @throws {never} @throws {never} */
export declare function inv(current: TurnReceipt): boolean;
/** Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority (spec/turnReceipt.md) @throws {never} @throws {never} */
export declare function canCheckTurn(receipt: TurnReceipt): boolean;
/** Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority (spec/turnReceipt.md) @throws {never} @throws {never} */
export declare function checkTurn(receipt: TurnReceipt, handled: boolean): TurnReceipt;
/** Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority (spec/turnReceipt.md) @throws {never} @throws {never} */
export declare function canCheckAuthority(receipt: TurnReceipt): boolean;
/** Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority (spec/turnReceipt.md) @throws {never} @throws {never} */
export declare function checkAuthority(receipt: TurnReceipt, validAuthority: boolean): TurnReceipt;
/** Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority (spec/turnReceipt.md) @throws {never} @throws {never} */
export declare function canReadPrevious(receipt: TurnReceipt): boolean;
/** Story: Record the gateway's delivery result once / A receipt belongs to a completed handled turn under current authority (spec/turnReceipt.md) @throws {never} @throws {never} */
export declare function readPrevious(receipt: TurnReceipt, identical: boolean, alreadyStored: boolean, previouslyUnknown: boolean, finalDelivery: boolean): TurnReceipt;
/** Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected (spec/turnReceipt.md) @throws {never} @throws {never} */
export declare function canCheckScope(receipt: TurnReceipt): boolean;
/** Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected (spec/turnReceipt.md) @throws {never} @throws {never} */
export declare function checkScope(receipt: TurnReceipt, collectedReplies: boolean, orderedIdsMatch: boolean, providerIds: boolean, history: boolean): TurnReceipt;
/** Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected (spec/turnReceipt.md) @throws {never} @throws {never} */
export declare function canCheckDelivery(receipt: TurnReceipt): boolean;
/** Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected (spec/turnReceipt.md) @throws {never} @throws {never} */
export declare function checkDelivery(receipt: TurnReceipt, accepted: boolean, providerIds: boolean, history: boolean, accountFree: boolean): TurnReceipt;
/** Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected (spec/turnReceipt.md) @throws {never} @throws {never} */
export declare function receiptReplyIdsMatch(loadedIds: string[], submittedIds: string[]): boolean;
/** Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected (spec/turnReceipt.md) @throws {never} @throws {never} */
export declare function noHistoryAllowed(accountFree: boolean, replyKind: string, reason: string, memberAbsent: boolean, knownApp: boolean): boolean;
/** Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected (spec/turnReceipt.md) @throws {never} @throws {never} */
export declare function lawReceiptRequiresExactOrder(firstId: string, secondId: string): boolean;
/** Story: Record the gateway's delivery result once / A receipt names exactly the replies the turn collected (spec/turnReceipt.md) @throws {never} @throws {never} */
export declare function lawAccountBoundReceiptNeedsHistory(replyKind: string, reason: string, memberAbsent: boolean, knownApp: boolean): boolean;
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} @throws {never} */
export declare function canRecordReceipt(receipt: TurnReceipt): boolean;
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} @throws {never} */
export declare function recordReceipt(receipt: TurnReceipt): TurnReceipt;
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} @throws {never} */
export declare function receiptAccepted(delivery: string): boolean;
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} @throws {never} */
export declare function bindReplyParents(delivery: string, replyCount: number, providerCount: number): boolean;
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} @throws {never} */
export declare function lawAmbiguousReceiptHasNoParent(delivery: string, replyCount: number, providerCount: number): boolean;
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} @throws {never} */
export declare function lawAcceptedSingleReplyKeepsParent(providerCount: number): boolean;
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} @throws {never} */
export declare function receiptFinal(delivery: string): boolean;
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} @throws {never} */
export declare function receiptMessageStatus(delivery: string): string;
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} @throws {never} */
export declare function stepReceiptNeedsAdmission(before: TurnReceipt, via: string, after: TurnReceipt): boolean;
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} @throws {never} */
export declare function sometimesCanStoreReceipt(receipt: TurnReceipt): boolean;
/** Story: Record the gateway's delivery result once / Update the turn and the reply history together (spec/turnReceipt.md) @throws {never} @throws {never} */
export declare function sometimesCanReplayReceipt(receipt: TurnReceipt): boolean;
/** Do the rules allow this event in this state? @throws {never} @throws {never} */
export declare function enabled(current: TurnReceipt, event: Event): boolean;
/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} @throws {never} */
export declare function step(current: TurnReceipt, event: Event): TurnReceipt;
/** Turn an untrusted value into an event, or undefined if it is not one. Use it wherever events enter the program: the proofs assume whole numbers and plain data, and this is what makes that true. The result is a fresh copy with exactly the fields the event has, so nothing the caller keeps can change it afterwards. @throws {never} @throws {never} */
export declare function parseEvent(x: unknown): Event | undefined;
/** Turn an untrusted value, such as a state loaded from storage, into a state, or undefined if it is not one. It must have exactly the state's shape (no other fields, whole numbers within their declared bounds, sets that hold nothing twice, prototype-free maps) and satisfy every `always` rule. The result is a fresh copy, so nothing the caller keeps can change it afterwards. @throws {never} @throws {never} */
export declare function parseState(x: unknown): TurnReceipt | undefined;
/** @throws {never} */
export declare function snapshot_turnReceipt<A>(value: A): A;
/** @throws {never} */
export declare function snapshot_in_turnReceipt<A>(value: A): A;
/** @throws {never} */
export declare function snapshot_cache_set_turnReceipt<S>(cache: Map<string, {
    readonly raw: string;
    readonly state: S;
}>, key: string, raw: string, state: S): void;
/** @throws {never} */
export declare function adapter_prove_turnReceipt<A, B extends {
    readonly type: string;
}>(state: A, event: B): adapter_runtime.Proven<A, "turnReceipt", B>;
/** @throws {never} */
export declare function adapter_stringify_turnReceipt(value: unknown): string;
