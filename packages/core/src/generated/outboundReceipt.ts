// GENERATED from spec/outboundReceipt.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Know whether a queued message reached the provider / A provider receipt advances through acceptance, send, delivery, and read (spec/outboundReceipt.md) */
export type ReceiptPhase = "Sending" | "QueuedBeforeAcceptance" | "ProviderAccepted" | "ProviderSent" | "ProviderDelivered" | "ProviderRead" | "ProviderFailed" | "AcceptanceUnknown" | "AcceptanceExpired" | "RetryScheduled" | "WaitingForReply" | "ProviderBlocked" | "OutsideReceipt";
/** Story: Know whether a queued message reached the provider / A provider receipt advances through acceptance, send, delivery, and read (spec/outboundReceipt.md) */
export interface ReceiptLifecycle { phase: ReceiptPhase }
/** Story: Know whether a queued message reached the provider / A provider failure either waits or ends the send (spec/outboundReceipt.md) */
export type FailureKind = "UnknownResult" | "Retryable" | "NeedReply" | "BlockedNumber" | "TerminalError";
/** Story: Know whether a queued message reached the provider / A send that may have reached the person keeps its person-cap slot (spec/outboundReceipt.md) */
export type ReturnsPersonSlotReceiptPhase = Extract<ReceiptPhase, "ProviderFailed" | "ProviderBlocked">;

/** One variant per transition in the spec. */
export type Event =
  | { type: "recordAcceptance"; providerPhase: ReceiptPhase }
  | { type: "applyReceipt"; providerPhase: ReceiptPhase }
  | { type: "holdUnrecordedReceipt" }
  | { type: "confirmNeverAdmitted"; neverAdmitted: boolean }
  | { type: "expireUnknown"; pastLimit: boolean }
  | { type: "recordProviderError"; failure: FailureKind; hasAttemptsLeft: boolean };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/outboundReceipt.md","transitions":{"recordAcceptance":"Story: Know whether a queued message reached the provider / A provider receipt advances through acceptance, send, delivery, and read","applyReceipt":"Story: Know whether a queued message reached the provider / A provider receipt advances through acceptance, send, delivery, and read","holdUnrecordedReceipt":"Story: Know whether a queued message reached the provider / An uncertain send waits for a receipt instead of sending again","confirmNeverAdmitted":"Story: Know whether a queued message reached the provider / An uncertain send waits for a receipt instead of sending again","expireUnknown":"Story: Know whether a queued message reached the provider / An uncertain send waits for a receipt instead of sending again","recordProviderError":"Story: Know whether a queued message reached the provider / A provider failure either waits or ends the send"},"guards":{"recordAcceptance":"Story: Know whether a queued message reached the provider / A provider receipt advances through acceptance, send, delivery, and read","applyReceipt":"Story: Know whether a queued message reached the provider / A provider receipt advances through acceptance, send, delivery, and read","holdUnrecordedReceipt":"Story: Know whether a queued message reached the provider / An uncertain send waits for a receipt instead of sending again","confirmNeverAdmitted":"Story: Know whether a queued message reached the provider / An uncertain send waits for a receipt instead of sending again","expireUnknown":"Story: Know whether a queued message reached the provider / An uncertain send waits for a receipt instead of sending again","recordProviderError":"Story: Know whether a queued message reached the provider / A provider failure either waits or ends the send"},"schemas":{"ReceiptPhase":"Story: Know whether a queued message reached the provider / A provider receipt advances through acceptance, send, delivery, and read","ReceiptLifecycle":"Story: Know whether a queued message reached the provider / A provider receipt advances through acceptance, send, delivery, and read","FailureKind":"Story: Know whether a queued message reached the provider / A provider failure either waits or ends the send","ReturnsPersonSlotReceiptPhase":"Story: Know whether a queued message reached the provider / A send that may have reached the person keeps its person-cap slot"}};

/** Story: Know whether a queued message reached the provider / A provider receipt advances through acceptance, send, delivery, and read (spec/outboundReceipt.md) */
export const initial: ReceiptLifecycle = { phase: "Sending" };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: ReceiptLifecycle): boolean {
  return true;
}

/** Story: Know whether a queued message reached the provider / A provider receipt advances through acceptance, send, delivery, and read (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function receiptRank(phase: ReceiptPhase): number {
  return phase === "ProviderAccepted" || phase === "QueuedBeforeAcceptance" ? 1 : (phase === "ProviderSent" ? 2 : (phase === "ProviderDelivered" ? 3 : (phase === "ProviderRead" ? 4 : 0)));
}

/** Story: Know whether a queued message reached the provider / A provider receipt advances through acceptance, send, delivery, and read (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function canRecordAcceptance(outbound: ReceiptLifecycle, providerPhase: ReceiptPhase): boolean {
  return (outbound.phase === "Sending" || outbound.phase === "AcceptanceUnknown") && ((receiptRank(providerPhase) > 0 && providerPhase !== "QueuedBeforeAcceptance") || providerPhase === "ProviderFailed");
}

/** Story: Know whether a queued message reached the provider / A provider receipt advances through acceptance, send, delivery, and read (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function recordAcceptance(outbound: ReceiptLifecycle, providerPhase: ReceiptPhase): ReceiptLifecycle {
  //@ ensures (inv(outbound) && canRecordAcceptance(outbound, providerPhase)) ==> stepReceiptsDoNotRegress(outbound, "recordAcceptance", \result)
  //@ ensures (inv(outbound) && canRecordAcceptance(outbound, providerPhase)) ==> stepUnrecordedReceiptWaits(outbound, "recordAcceptance", \result)
  return { phase: providerPhase };
}

/** Story: Know whether a queued message reached the provider / A provider receipt advances through acceptance, send, delivery, and read (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function canApplyReceipt(outbound: ReceiptLifecycle, providerPhase: ReceiptPhase): boolean {
  const local_0 = receiptRank(outbound.phase);
  return local_0 > 0 && (providerPhase === "ProviderFailed" ? outbound.phase === "ProviderAccepted" || outbound.phase === "ProviderSent" : receiptRank(providerPhase) > local_0);
}

/** Story: Know whether a queued message reached the provider / A provider receipt advances through acceptance, send, delivery, and read (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function applyReceipt(outbound: ReceiptLifecycle, providerPhase: ReceiptPhase): ReceiptLifecycle {
  //@ ensures (inv(outbound) && canApplyReceipt(outbound, providerPhase)) ==> stepReceiptsDoNotRegress(outbound, "applyReceipt", \result)
  //@ ensures (inv(outbound) && canApplyReceipt(outbound, providerPhase)) ==> stepUnrecordedReceiptWaits(outbound, "applyReceipt", \result)
  return { phase: providerPhase };
}

/** Story: Know whether a queued message reached the provider / A provider receipt advances through acceptance, send, delivery, and read (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function stepReceiptsDoNotRegress(before: ReceiptLifecycle, via: string, after: ReceiptLifecycle): boolean {
  return !(via === "applyReceipt" && after.phase !== "ProviderFailed") || receiptRank(after.phase) > receiptRank(before.phase);
}

/** Story: Know whether a queued message reached the provider / A provider receipt advances through acceptance, send, delivery, and read (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function lawDeliveredIgnoresFailure(phase: ReceiptPhase): boolean {
  //@ ensures \result === true
  return !(phase === "ProviderDelivered" || phase === "ProviderRead") || !canApplyReceipt(({ phase: phase } as ReceiptLifecycle), "ProviderFailed");
}

/** Story: Know whether a queued message reached the provider / A terminal receipt preserves the recipient cap after payload erasure (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function keepScrubbedRecipientCount(phase: ReceiptPhase, nonmember: boolean, hadAddress: boolean, windowOpen: boolean): boolean {
  return (phase === "ProviderDelivered" || phase === "ProviderRead") && nonmember && hadAddress && windowOpen;
}

/** Story: Know whether a queued message reached the provider / A terminal receipt preserves the recipient cap after payload erasure (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function lawFailedReceiptHasNoScrubbedRecipientCount(nonmember: boolean, hadAddress: boolean, windowOpen: boolean): boolean {
  //@ ensures \result === true
  return !keepScrubbedRecipientCount("ProviderFailed", nonmember, hadAddress, windowOpen);
}

/** Story: Know whether a queued message reached the provider / A terminal receipt preserves the recipient cap after payload erasure (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function lawScrubbedRecipientCountRequiresOpenWindow(phase: ReceiptPhase, nonmember: boolean, hadAddress: boolean): boolean {
  //@ ensures \result === true
  return !keepScrubbedRecipientCount(phase, nonmember, hadAddress, false);
}

/** Story: Know whether a queued message reached the provider / An uncertain send waits for a receipt instead of sending again (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function canHoldUnrecordedReceipt(outbound: ReceiptLifecycle): boolean {
  return outbound.phase === "Sending";
}

/** Story: Know whether a queued message reached the provider / An uncertain send waits for a receipt instead of sending again (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function holdUnrecordedReceipt(outbound: ReceiptLifecycle): ReceiptLifecycle {
  //@ ensures (inv(outbound) && canHoldUnrecordedReceipt(outbound)) ==> stepReceiptsDoNotRegress(outbound, "holdUnrecordedReceipt", \result)
  //@ ensures (inv(outbound) && canHoldUnrecordedReceipt(outbound)) ==> stepUnrecordedReceiptWaits(outbound, "holdUnrecordedReceipt", \result)
  return { phase: "AcceptanceUnknown" };
}

/** Story: Know whether a queued message reached the provider / An uncertain send waits for a receipt instead of sending again (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function stepUnrecordedReceiptWaits(before: ReceiptLifecycle, via: string, after: ReceiptLifecycle): boolean {
  return !(via === "holdUnrecordedReceipt") || (before.phase === "Sending" && after.phase === "AcceptanceUnknown");
}

/** Story: Know whether a queued message reached the provider / An uncertain send waits for a receipt instead of sending again (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function canConfirmNeverAdmitted(outbound: ReceiptLifecycle, neverAdmitted: boolean): boolean {
  return outbound.phase === "AcceptanceUnknown" && neverAdmitted;
}

/** Story: Know whether a queued message reached the provider / An uncertain send waits for a receipt instead of sending again (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function confirmNeverAdmitted(outbound: ReceiptLifecycle, neverAdmitted: boolean): ReceiptLifecycle {
  //@ ensures (inv(outbound) && canConfirmNeverAdmitted(outbound, neverAdmitted)) ==> stepReceiptsDoNotRegress(outbound, "confirmNeverAdmitted", \result)
  //@ ensures (inv(outbound) && canConfirmNeverAdmitted(outbound, neverAdmitted)) ==> stepUnrecordedReceiptWaits(outbound, "confirmNeverAdmitted", \result)
  return { phase: "RetryScheduled" };
}

/** Story: Know whether a queued message reached the provider / An uncertain send waits for a receipt instead of sending again (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function canExpireUnknown(outbound: ReceiptLifecycle, pastLimit: boolean): boolean {
  return outbound.phase === "AcceptanceUnknown" && pastLimit;
}

/** Story: Know whether a queued message reached the provider / An uncertain send waits for a receipt instead of sending again (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function expireUnknown(outbound: ReceiptLifecycle, pastLimit: boolean): ReceiptLifecycle {
  //@ ensures (inv(outbound) && canExpireUnknown(outbound, pastLimit)) ==> stepReceiptsDoNotRegress(outbound, "expireUnknown", \result)
  //@ ensures (inv(outbound) && canExpireUnknown(outbound, pastLimit)) ==> stepUnrecordedReceiptWaits(outbound, "expireUnknown", \result)
  return { phase: "AcceptanceExpired" };
}

/** Story: Know whether a queued message reached the provider / An uncertain send waits for a receipt instead of sending again (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function sometimesCanCheckUnknown(outbound: ReceiptLifecycle): boolean {
  return outbound.phase === "AcceptanceUnknown";
}

/** Story: Know whether a queued message reached the provider / An uncertain send waits for a receipt instead of sending again (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function sometimesCanRead(outbound: ReceiptLifecycle): boolean {
  return outbound.phase === "ProviderRead";
}

/** Story: Know whether a queued message reached the provider / A provider failure either waits or ends the send (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function canRecordProviderError(outbound: ReceiptLifecycle): boolean {
  return outbound.phase === "Sending";
}

/** Story: Know whether a queued message reached the provider / A provider failure either waits or ends the send (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function recordProviderError(outbound: ReceiptLifecycle, failure: FailureKind, hasAttemptsLeft: boolean): ReceiptLifecycle {
  //@ ensures (inv(outbound) && canRecordProviderError(outbound)) ==> stepReceiptsDoNotRegress(outbound, "recordProviderError", \result)
  //@ ensures (inv(outbound) && canRecordProviderError(outbound)) ==> stepUnrecordedReceiptWaits(outbound, "recordProviderError", \result)
  return { phase: failure === "UnknownResult" ? "AcceptanceUnknown" : (failure === "NeedReply" ? "WaitingForReply" : (failure === "BlockedNumber" ? "ProviderBlocked" : (failure === "Retryable" && hasAttemptsLeft ? "RetryScheduled" : "ProviderFailed"))) };
}

/** Story: Know whether a queued message reached the provider / A provider failure either waits or ends the send (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function lawAnUnknownResultDoesNotRetry(hasAttemptsLeft: boolean): boolean {
  //@ ensures \result === true
  return recordProviderError(initial, "UnknownResult", hasAttemptsLeft).phase === "AcceptanceUnknown";
}

/** Story: Know whether a queued message reached the provider / A send that may have reached the person keeps its person-cap slot (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function returnsPersonSlot(phase: ReceiptPhase): boolean {
  return phase === "ProviderFailed" || phase === "ProviderBlocked";
}

/** Story: Know whether a queued message reached the provider / A send that may have reached the person keeps its person-cap slot (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function lawUncertainSendKeepsSlot(phase: ReceiptPhase): boolean {
  //@ ensures \result === true
  return !(phase === "AcceptanceUnknown" || phase === "AcceptanceExpired" || receiptRank(phase) > 0) || !returnsPersonSlot(phase);
}

/** Story: Know whether a queued message reached the provider / An acceptance records a send time only for a send that went out (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function acceptanceRecordsSend(phase: ReceiptPhase): boolean {
  return receiptRank(phase) > 0;
}

/** Story: Know whether a queued message reached the provider / An acceptance records a send time only for a send that went out (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function acceptanceEndsRow(phase: ReceiptPhase, receiptOwner: boolean, member: boolean): boolean {
  return phase === "ProviderDelivered" || phase === "ProviderRead" || phase === "ProviderFailed" || (receiptOwner && !member && receiptRank(phase) > 0);
}

/** Story: Know whether a queued message reached the provider / An acceptance records a send time only for a send that went out (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function lawFailedAcceptanceRecordsNoSend(phase: ReceiptPhase): boolean {
  //@ ensures \result === true
  return !(phase === "ProviderFailed") || !acceptanceRecordsSend(phase);
}

/** Story: Know whether a queued message reached the provider / An acceptance records a send time only for a send that went out (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function lawReceiptOwnerEndsNonMemberRow(phase: ReceiptPhase): boolean {
  //@ ensures \result === true
  return !(receiptRank(phase) > 0) || acceptanceEndsRow(phase, true, false);
}

/** Story: Know whether a queued message reached the provider / An acceptance records a send time only for a send that went out (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function keepAcceptedRecipientCount(phase: ReceiptPhase, receiptOwner: boolean, nonmember: boolean, hadAddress: boolean, windowOpen: boolean): boolean {
  return keepScrubbedRecipientCount(phase, nonmember, hadAddress, windowOpen) || (acceptanceEndsRow(phase, receiptOwner, !nonmember) && acceptanceRecordsSend(phase) && nonmember && hadAddress && windowOpen);
}

/** Story: Know whether a queued message reached the provider / An acceptance records a send time only for a send that went out (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function lawReceiptOwnerAcceptanceKeepsRecipientCount(phase: ReceiptPhase): boolean {
  //@ ensures \result === true
  return !(receiptRank(phase) > 0) || keepAcceptedRecipientCount(phase, true, true, true, true);
}

/** Story: Know whether a queued message reached the provider / An acceptance records a send time only for a send that went out (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function lawFailedAcceptanceHasNoRecipientCount(receiptOwner: boolean, nonmember: boolean, hadAddress: boolean, windowOpen: boolean): boolean {
  //@ ensures \result === true
  return !keepAcceptedRecipientCount("ProviderFailed", receiptOwner, nonmember, hadAddress, windowOpen);
}

/** Story: Know whether a queued message reached the provider / A gateway reply with no final receipt ends after the receipt deadline (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function gatewayReplyPhase(pastLimit: boolean): ReceiptPhase {
  return pastLimit ? "AcceptanceExpired" : "AcceptanceUnknown";
}

/** Story: Know whether a queued message reached the provider / A gateway reply with no final receipt ends after the receipt deadline (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function gatewayReceiptApplies(replyStatus: string, delivery: string): boolean {
  return replyStatus === "collected" || replyStatus === "send_unknown" || (replyStatus === "failed_unknown" && delivery !== "unknown");
}

/** Story: Know whether a queued message reached the provider / A gateway reply with no final receipt ends after the receipt deadline (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function gatewayReplySendTime(replyStatus: string, collectedAt: number, receivedAt: number): number {
  return replyStatus === "failed_unknown" ? collectedAt : receivedAt;
}

/** Story: Know whether a queued message reached the provider / A gateway reply with no final receipt ends after the receipt deadline (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function lawExpiredReplySendsAtCollection(replyStatus: string, collectedAt: number, receivedAt: number): boolean {
  //@ ensures \result === true
  return !(replyStatus === "failed_unknown") || gatewayReplySendTime(replyStatus, collectedAt, receivedAt) === collectedAt;
}

/** Story: Know whether a queued message reached the provider / A gateway reply with no final receipt ends after the receipt deadline (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function lawReplySendTimeNotAfterReceipt(replyStatus: string, collectedAt: number, receivedAt: number): boolean {
  //@ ensures \result === true
  return !(collectedAt <= receivedAt) || gatewayReplySendTime(replyStatus, collectedAt, receivedAt) <= receivedAt;
}

/** Story: Know whether a queued message reached the provider / A gateway reply with no final receipt ends after the receipt deadline (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function lawLateUnknownReceiptKeepsExpiredReply(replyStatus: string): boolean {
  //@ ensures \result === true
  return !(replyStatus === "failed_unknown") || !gatewayReceiptApplies(replyStatus, "unknown");
}

/** Story: Know whether a queued message reached the provider / A gateway reply with no final receipt ends after the receipt deadline (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function lawGatewayReceiptNeverChangesAFinalReply(delivery: string): boolean {
  //@ ensures \result === true
  return !gatewayReceiptApplies("sent", delivery) && !gatewayReceiptApplies("accepted", delivery);
}

/** Story: Know whether a queued message reached the provider / A gateway reply with no final receipt ends after the receipt deadline (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function lawLateFinalReceiptEndsAnExpiredReply(delivery: string): boolean {
  //@ ensures \result === true
  return !(delivery !== "unknown") || gatewayReceiptApplies("failed_unknown", delivery);
}

/** Story: Know whether a queued message reached the provider / A gateway reply with no final receipt ends after the receipt deadline (spec/outboundReceipt.md) @throws {never} */
//@ pure
export function lawExpiredGatewayReplyKeepsSlot(pastLimit: boolean): boolean {
  //@ ensures \result === true
  return !returnsPersonSlot(gatewayReplyPhase(pastLimit));
}

function adapter_field_outboundReceipt(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: ReceiptLifecycle, event: Event): boolean {
  if (event.type === "recordAcceptance") return canRecordAcceptance(current, event.providerPhase);
  if (event.type === "applyReceipt") return canApplyReceipt(current, event.providerPhase);
  if (event.type === "holdUnrecordedReceipt") return canHoldUnrecordedReceipt(current);
  if (event.type === "confirmNeverAdmitted") return canConfirmNeverAdmitted(current, event.neverAdmitted);
  if (event.type === "expireUnknown") return canExpireUnknown(current, event.pastLimit);
  if (event.type === "recordProviderError") return canRecordProviderError(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: ReceiptLifecycle, event: Event): ReceiptLifecycle {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "recordAcceptance") return canRecordAcceptance(current, event.providerPhase) ? recordAcceptance(current, event.providerPhase) : current;
  if (event.type === "applyReceipt") return canApplyReceipt(current, event.providerPhase) ? applyReceipt(current, event.providerPhase) : current;
  if (event.type === "holdUnrecordedReceipt") return canHoldUnrecordedReceipt(current) ? holdUnrecordedReceipt(current) : current;
  if (event.type === "confirmNeverAdmitted") return canConfirmNeverAdmitted(current, event.neverAdmitted) ? confirmNeverAdmitted(current, event.neverAdmitted) : current;
  if (event.type === "expireUnknown") return canExpireUnknown(current, event.pastLimit) ? expireUnknown(current, event.pastLimit) : current;
  if (event.type === "recordProviderError") return canRecordProviderError(current) ? recordProviderError(current, event.failure, event.hasAttemptsLeft) : current;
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
    if (type === "recordAcceptance") { const r0 = Object.hasOwn(raw, "providerPhase") ? raw["providerPhase"] : undefined; const p0 = (r0 === "Sending" || r0 === "QueuedBeforeAcceptance" || r0 === "ProviderAccepted" || r0 === "ProviderSent" || r0 === "ProviderDelivered" || r0 === "ProviderRead" || r0 === "ProviderFailed" || r0 === "AcceptanceUnknown" || r0 === "AcceptanceExpired" || r0 === "RetryScheduled" || r0 === "WaitingForReply" || r0 === "ProviderBlocked" || r0 === "OutsideReceipt") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "recordAcceptance", providerPhase: p0 }; }
    if (type === "applyReceipt") { const r0 = Object.hasOwn(raw, "providerPhase") ? raw["providerPhase"] : undefined; const p0 = (r0 === "Sending" || r0 === "QueuedBeforeAcceptance" || r0 === "ProviderAccepted" || r0 === "ProviderSent" || r0 === "ProviderDelivered" || r0 === "ProviderRead" || r0 === "ProviderFailed" || r0 === "AcceptanceUnknown" || r0 === "AcceptanceExpired" || r0 === "RetryScheduled" || r0 === "WaitingForReply" || r0 === "ProviderBlocked" || r0 === "OutsideReceipt") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "applyReceipt", providerPhase: p0 }; }
    if (type === "holdUnrecordedReceipt") return { type: "holdUnrecordedReceipt" };
    if (type === "confirmNeverAdmitted") { const r0 = Object.hasOwn(raw, "neverAdmitted") ? raw["neverAdmitted"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "confirmNeverAdmitted", neverAdmitted: p0 }; }
    if (type === "expireUnknown") { const r0 = Object.hasOwn(raw, "pastLimit") ? raw["pastLimit"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "expireUnknown", pastLimit: p0 }; }
    if (type === "recordProviderError") { const r0 = Object.hasOwn(raw, "failure") ? raw["failure"] : undefined; const p0 = (r0 === "UnknownResult" || r0 === "Retryable" || r0 === "NeedReply" || r0 === "BlockedNumber" || r0 === "TerminalError") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "hasAttemptsLeft") ? raw["hasAttemptsLeft"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "recordProviderError", failure: p0, hasAttemptsLeft: p1 }; }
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
export function parseState(x: unknown): ReceiptLifecycle | undefined {
  try {
    const parse_ReceiptLifecycle = (v: unknown): ReceiptLifecycle | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 1) return undefined; const f0_r0 = adapter_field_outboundReceipt(o0, "phase"); const f0_v0 = (f0_r0 === "Sending" || f0_r0 === "QueuedBeforeAcceptance" || f0_r0 === "ProviderAccepted" || f0_r0 === "ProviderSent" || f0_r0 === "ProviderDelivered" || f0_r0 === "ProviderRead" || f0_r0 === "ProviderFailed" || f0_r0 === "AcceptanceUnknown" || f0_r0 === "AcceptanceExpired" || f0_r0 === "RetryScheduled" || f0_r0 === "WaitingForReply" || f0_r0 === "ProviderBlocked" || f0_r0 === "OutsideReceipt") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; return { phase: f0_v0 }; };
    const parsed: ReceiptLifecycle | undefined = parse_ReceiptLifecycle(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): ReceiptLifecycle {
  //@ ensures inv(\result)
  return initial;
}
