// GENERATED from spec/turnReceiptJourney.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type ReceiptPhase as turnReceipt_ReceiptPhase, type TurnReceipt as turnReceipt_TurnReceipt, initial as turnReceipt_initial, canCheckTurn as turnReceipt_canCheckTurn, checkTurn as turnReceipt_checkTurn, canCheckAuthority as turnReceipt_canCheckAuthority, checkAuthority as turnReceipt_checkAuthority, canReadPrevious as turnReceipt_canReadPrevious, readPrevious as turnReceipt_readPrevious, canCheckScope as turnReceipt_canCheckScope, checkScope as turnReceipt_checkScope, canCheckDelivery as turnReceipt_canCheckDelivery, checkDelivery as turnReceipt_checkDelivery, receiptReplyIdsMatch as turnReceipt_receiptReplyIdsMatch, noHistoryAllowed as turnReceipt_noHistoryAllowed, lawReceiptRequiresExactOrder as turnReceipt_lawReceiptRequiresExactOrder, lawAccountBoundReceiptNeedsHistory as turnReceipt_lawAccountBoundReceiptNeedsHistory, canRecordReceipt as turnReceipt_canRecordReceipt, recordReceipt as turnReceipt_recordReceipt, receiptAccepted as turnReceipt_receiptAccepted, bindReplyParents as turnReceipt_bindReplyParents, lawAmbiguousReceiptHasNoParent as turnReceipt_lawAmbiguousReceiptHasNoParent, lawAcceptedSingleReplyKeepsParent as turnReceipt_lawAcceptedSingleReplyKeepsParent, receiptFinal as turnReceipt_receiptFinal, receiptMessageStatus as turnReceipt_receiptMessageStatus, stepReceiptNeedsAdmission as turnReceipt_stepReceiptNeedsAdmission, sometimesCanStoreReceipt as turnReceipt_sometimesCanStoreReceipt, sometimesCanReplayReceipt as turnReceipt_sometimesCanReplayReceipt } from "./turnReceipt.ts";

/** Story: Keep a single delivery result for a collected reply / A receipt and its reply status change together (spec/turnReceiptJourney.md) */
export type DeliveryReport = "UnknownReport" | "AcceptedReport" | "AlternativeAcceptance" | "RejectedReport";
/** Story: Keep a single delivery result for a collected reply / A receipt and its reply status change together (spec/turnReceiptJourney.md) */
export type ReceiptObservation =
  | { tag: "NoReceipt" }
  | { tag: "SavedReceipt"; report: DeliveryReport };
/** Story: Keep a single delivery result for a collected reply / A receipt and its reply status change together (spec/turnReceiptJourney.md) */
export type ReceiptJourneyResult = "ReportStored" | "ReportReplayed" | "ReportConflict";
/** Story: Keep a single delivery result for a collected reply / A receipt and its reply status change together (spec/turnReceiptJourney.md) */
export interface ReceiptJourney { receipt: ReceiptObservation; replyStatus: string }
/** Story: Keep a single delivery result for a collected reply / A receipt and its reply status change together (spec/turnReceiptJourney.md) */
export interface ReceiptJourneyStep { state: ReceiptJourney; out: ReceiptJourneyResult[] }

/** One variant per transition in the spec. */
export type Event =
  | { type: "reportDelivery"; report: DeliveryReport };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/turnReceiptJourney.md","transitions":{"reportDelivery":"Story: Keep a single delivery result for a collected reply / An exact replay leaves both records unchanged"},"guards":{"reportDelivery":"Story: Keep a single delivery result for a collected reply / An exact replay leaves both records unchanged"},"schemas":{"DeliveryReport":"Story: Keep a single delivery result for a collected reply / A receipt and its reply status change together","ReceiptObservation":"Story: Keep a single delivery result for a collected reply / A receipt and its reply status change together","ReceiptJourneyResult":"Story: Keep a single delivery result for a collected reply / A receipt and its reply status change together","ReceiptJourney":"Story: Keep a single delivery result for a collected reply / A receipt and its reply status change together","ReceiptJourneyStep":"Story: Keep a single delivery result for a collected reply / A receipt and its reply status change together"}};

/** Story: Keep a single delivery result for a collected reply / A receipt and its reply status change together (spec/turnReceiptJourney.md) */
export const initial: ReceiptJourney = { receipt: ({ tag: "NoReceipt" } as ReceiptObservation), replyStatus: "collected" };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: ReceiptJourney): boolean {
  return alwaysReplyStatusMatchesReceipt(current);
}

/** Story: Keep a single delivery result for a collected reply / A receipt and its reply status change together (spec/turnReceiptJourney.md) @throws {never} */
//@ pure
export function delivery(report: DeliveryReport): string {
  return report === "UnknownReport" ? "unknown" : (report === "RejectedReport" ? "rejected" : "accepted");
}

/** Story: Keep a single delivery result for a collected reply / A receipt and its reply status change together (spec/turnReceiptJourney.md) @throws {never} */
//@ pure
export function hasReceipt(r: ReceiptObservation): boolean {
  return r.tag === "NoReceipt" ? false : true;
}

/** Story: Keep a single delivery result for a collected reply / A receipt and its reply status change together (spec/turnReceiptJourney.md) @throws {never} */
//@ pure
export function receiptIs(r: ReceiptObservation, report: DeliveryReport): boolean {
  return r.tag === "SavedReceipt" ? r.report === report : false;
}

/** Story: Keep a single delivery result for a collected reply / A receipt and its reply status change together (spec/turnReceiptJourney.md) @throws {never} */
//@ pure
export function replyStatusFor(receipt: ReceiptObservation): string {
  return receipt.tag === "NoReceipt" ? "collected" : turnReceipt_receiptMessageStatus(delivery(receipt.report));
}

/** Story: Keep a single delivery result for a collected reply / A receipt and its reply status change together (spec/turnReceiptJourney.md) @throws {never} */
//@ pure
export function alwaysReplyStatusMatchesReceipt(s: ReceiptJourney): boolean {
  return s.replyStatus === replyStatusFor(s.receipt);
}

/** Story: Keep a single delivery result for a collected reply / A receipt and its reply status change together (spec/turnReceiptJourney.md) @throws {never} */
//@ pure
export function sometimesStoresAnUnknownReceipt(s: ReceiptJourney): boolean {
  return receiptIs(s.receipt, "UnknownReport");
}

/** Story: Keep a single delivery result for a collected reply / A receipt and its reply status change together (spec/turnReceiptJourney.md) @throws {never} */
//@ pure
export function sometimesStoresAnAcceptedReceipt(s: ReceiptJourney): boolean {
  return receiptIs(s.receipt, "AcceptedReport");
}

/** Story: Keep a single delivery result for a collected reply / A receipt and its reply status change together (spec/turnReceiptJourney.md) @throws {never} */
//@ pure
export function sometimesStoresARejectedReceipt(s: ReceiptJourney): boolean {
  return receiptIs(s.receipt, "RejectedReport");
}

/** Story: Keep a single delivery result for a collected reply / An exact replay leaves both records unchanged (spec/turnReceiptJourney.md) @throws {never} */
//@ pure
export function canReportDelivery(s: ReceiptJourney, report: DeliveryReport): boolean {
  return true;
}

/** Story: Keep a single delivery result for a collected reply / An exact replay leaves both records unchanged (spec/turnReceiptJourney.md) @throws {never} */
//@ pure
export function reportDelivery(s: ReceiptJourney, report: DeliveryReport): ReceiptJourneyStep {
  //@ ensures (inv(s) && canReportDelivery(s, report)) ==> alwaysReplyStatusMatchesReceipt(\result.state)
  //@ ensures (inv(s) && canReportDelivery(s, report)) ==> stepAStoredFinalReportStays(s, \result.state)
  const local_0: ReceiptObservation = ({ tag: "SavedReceipt", report: report } as ReceiptObservation);
  const local_1: turnReceipt_TurnReceipt = turnReceipt_readPrevious(({ phase: "CheckingPrevious" } as turnReceipt_TurnReceipt), receiptIs(s.receipt, report), hasReceipt(s.receipt), receiptIs(s.receipt, "UnknownReport"), turnReceipt_receiptFinal(delivery(report)));
  return turnReceipt_canCheckScope(local_1) ? ({ state: ({ receipt: local_0, replyStatus: replyStatusFor(local_0) } as ReceiptJourney), out: (["ReportStored"] as ReceiptJourneyResult[]) } as ReceiptJourneyStep) : ({ state: s, out: ([local_1.phase === "Replayed" ? "ReportReplayed" : "ReportConflict"] as ReceiptJourneyResult[]) } as ReceiptJourneyStep);
}

/** Story: Keep a single delivery result for a collected reply / An exact replay leaves both records unchanged (spec/turnReceiptJourney.md) @throws {never} */
//@ pure
export function stepAStoredFinalReportStays(before: ReceiptJourney, after: ReceiptJourney): boolean {
  return !(hasReceipt(before.receipt) && !receiptIs(before.receipt, "UnknownReport")) || equal_turnReceiptJourney(after, before);
}

function adapter_field_turnReceiptJourney(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: ReceiptJourney, event: Event): boolean {
  if (event.type === "reportDelivery") return canReportDelivery(current, event.report);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged; the result holds the state and what the event output. @throws {never} */
//@ pure
export function step(current: ReceiptJourney, event: Event): ReceiptJourneyStep {
  //@ requires inv(current)
  //@ ensures inv(\result.state)
  if (event.type === "reportDelivery") return canReportDelivery(current, event.report) ? reportDelivery(current, event.report) : { state: current, out: ([] as ReceiptJourneyResult[]) };
  return { state: current, out: ([] as ReceiptJourneyResult[]) };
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
    if (type === "reportDelivery") { const r0 = Object.hasOwn(raw, "report") ? raw["report"] : undefined; const p0 = (r0 === "UnknownReport" || r0 === "AcceptedReport" || r0 === "AlternativeAcceptance" || r0 === "RejectedReport") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "reportDelivery", report: p0 }; }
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
export function parseState(x: unknown): ReceiptJourney | undefined {
  try {
    const parse_ReceiptObservation = (v: unknown): ReceiptObservation | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const tag0 = adapter_field_turnReceiptJourney(o0, "tag"); if (tag0 === "NoReceipt") { if (Reflect.ownKeys(o0).length !== 1) return undefined; return { tag: "NoReceipt" }; } if (tag0 === "SavedReceipt") { if (Reflect.ownKeys(o0).length !== 2) return undefined; const a0_1_r0 = adapter_field_turnReceiptJourney(o0, "report"); const a0_1_v0 = (a0_1_r0 === "UnknownReport" || a0_1_r0 === "AcceptedReport" || a0_1_r0 === "AlternativeAcceptance" || a0_1_r0 === "RejectedReport") ? a0_1_r0 : undefined; if (a0_1_v0 === undefined) return undefined; return { tag: "SavedReceipt", report: a0_1_v0 }; } return undefined; };
    const parse_ReceiptJourney = (v: unknown): ReceiptJourney | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 2) return undefined; const f0_r0 = adapter_field_turnReceiptJourney(o0, "receipt"); const f0_v0 = parse_ReceiptObservation(f0_r0); if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_turnReceiptJourney(o0, "replyStatus"); const f0_v1 = typeof f0_r1 === "string" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; return { receipt: f0_v0, replyStatus: f0_v1 }; };
    const parsed: ReceiptJourney | undefined = parse_ReceiptJourney(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): ReceiptJourney {
  //@ ensures inv(\result)
  return initial;
}

/** Equality by structure, as Quint and the proof compare records, lists, maps and variants (none holds a set). @throws {never} */
export function equal_turnReceiptJourney(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!equal_turnReceiptJourney(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => Object.hasOwn(b, k) && equal_turnReceiptJourney((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
