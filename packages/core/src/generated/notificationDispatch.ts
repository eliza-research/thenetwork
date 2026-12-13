// GENERATED from spec/notificationDispatch.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Get a pending inbox update only while it is relevant / Re-read the planned items before recording a digest (spec/notificationDispatch.md) */
export type DigestPhase = "DigestStarting" | "ReusingDigest" | "RebuildingDigest" | "EnqueueingDigest" | "DigestQueued" | "DigestCancelled" | "ReadingQueuedItems" | "QueuedDigestNeeded" | "QueuedDigestObsolete";
/** Story: Get a pending inbox update only while it is relevant / Re-read the planned items before recording a digest (spec/notificationDispatch.md) */
export interface DigestFlow { phase: DigestPhase }
/** Story: Get a pending inbox update only while it is relevant / Settle a reserved slot from the queue outcome (spec/notificationDispatch.md) */
export type DigestReceipt = "AwaitingDigestReceipt" | "DigestAccepted" | "DigestUnsent";

/** One variant per transition in the spec. */
export type Event =
  | { type: "rereadItems"; plannedCount: number; remainingCount: number; recipientAvailable: boolean; destinationChanged: boolean }
  | { type: "recordDigest"; recorded: boolean }
  | { type: "enqueueDigest" }
  | { type: "readQueuedDigest"; sameDigest: boolean }
  | { type: "revalidateQueuedItems"; allPresent: boolean; anyExpired: boolean; anyUnseen: boolean };

/** Story: Get a pending inbox update only while it is relevant / Re-read the planned items before recording a digest (spec/notificationDispatch.md) */
export const initial: DigestFlow = { phase: "DigestStarting" };

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: DigestFlow): boolean {
  return true;
}

/** Story: Get a pending inbox update only while it is relevant / Re-read the planned items before recording a digest (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function inboxItemStillPending(seen: boolean, notified: boolean): boolean {
  return !seen && !notified;
}

/** Story: Get a pending inbox update only while it is relevant / Re-read the planned items before recording a digest (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function inboxItemExpired(hasExpiry: boolean, expiresAt: number, at: number): boolean {
  return hasExpiry && expiresAt <= at;
}

/** Story: Get a pending inbox update only while it is relevant / Re-read the planned items before recording a digest (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function inboxItemDigestible(seen: boolean, notified: boolean, hasExpiry: boolean, expiresAt: number, at: number): boolean {
  return inboxItemStillPending(seen, notified) && !inboxItemExpired(hasExpiry, expiresAt, at);
}

/** Story: Get a pending inbox update only while it is relevant / Re-read the planned items before recording a digest (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function lawExpiredItemLeavesTheDigest(seen: boolean, notified: boolean, expiresAt: number, at: number): boolean {
  //@ ensures \result === true
  return !(expiresAt <= at) || !inboxItemDigestible(seen, notified, true, expiresAt, at);
}

/** Story: Get a pending inbox update only while it is relevant / Re-read the planned items before recording a digest (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function inboxItemAllowedForRecipient(requested: boolean, proactiveAllowed: boolean): boolean {
  return requested || proactiveAllowed;
}

/** Story: Get a pending inbox update only while it is relevant / Re-read the planned items before recording a digest (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function rereadCountsPossible(plannedCount: number, remainingCount: number): boolean {
  return plannedCount >= 1 && remainingCount >= 0 && remainingCount <= plannedCount;
}

/** Story: Get a pending inbox update only while it is relevant / Re-read the planned items before recording a digest (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function canRereadItems(digest: DigestFlow, plannedCount: number, remainingCount: number): boolean {
  return digest.phase === "DigestStarting" && rereadCountsPossible(plannedCount, remainingCount);
}

/** Story: Get a pending inbox update only while it is relevant / Re-read the planned items before recording a digest (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function rereadItems(digest: DigestFlow, plannedCount: number, remainingCount: number, recipientAvailable: boolean, destinationChanged: boolean): DigestFlow {
  //@ ensures (inv(digest) && canRereadItems(digest, plannedCount, remainingCount)) ==> stepQueueRequiresRecordedDigest(digest, "rereadItems", \result)
  return { phase: remainingCount === 0 || !recipientAvailable ? "DigestCancelled" : (remainingCount === plannedCount && !destinationChanged ? "ReusingDigest" : "RebuildingDigest") };
}

/** Story: Get a pending inbox update only while it is relevant / Re-read the planned items before recording a digest (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function lawMissingRecipientCancels(plannedCount: number, remainingCount: number, destinationChanged: boolean): boolean {
  //@ ensures \result === true
  return rereadItems(initial, plannedCount, remainingCount, false, destinationChanged).phase === "DigestCancelled";
}

/** Story: Get a pending inbox update only while it is relevant / Respect the member's settings in every source app (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function digestAppAllowsItem(active: boolean, paused: boolean, requested: boolean): boolean {
  return active && inboxItemAllowedForRecipient(requested, !paused);
}

/** Story: Get a pending inbox update only while it is relevant / Respect the member's settings in every source app (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function lawPausedAppRequiresARequest(active: boolean): boolean {
  //@ ensures \result === true
  return !digestAppAllowsItem(active, true, false) && digestAppAllowsItem(active, true, true) === active;
}

/** Story: Get a pending inbox update only while it is relevant / Respect the member's settings in every source app (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function lawInactiveAppCannotNotify(paused: boolean, requested: boolean): boolean {
  //@ ensures \result === true
  return !digestAppAllowsItem(false, paused, requested);
}

/** Story: Get a pending inbox update only while it is relevant / The sink receives only a recorded digest (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function digestItemSetCanBeRecorded(itemCount: number, pendingOwnedCount: number): boolean {
  return itemCount > 0 && itemCount === pendingOwnedCount;
}

/** Story: Get a pending inbox update only while it is relevant / The sink receives only a recorded digest (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function digestWithinWeeklyCap(countsTowardCap: boolean, countedSends: number, weeklyCap: number): boolean {
  return !countsTowardCap || countedSends < weeklyCap;
}

/** Story: Get a pending inbox update only while it is relevant / The sink receives only a recorded digest (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function lawRecordedCountingDigestStaysUnderCap(countedSends: number, weeklyCap: number): boolean {
  //@ ensures \result === true
  return !digestWithinWeeklyCap(true, countedSends, weeklyCap) || exact_notificationDispatch(countedSends + 1) <= weeklyCap;
}

/** Story: Get a pending inbox update only while it is relevant / The sink receives only a recorded digest (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function canRecordDigest(digest: DigestFlow): boolean {
  return digest.phase === "ReusingDigest" || digest.phase === "RebuildingDigest";
}

/** Story: Get a pending inbox update only while it is relevant / The sink receives only a recorded digest (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function recordDigest(digest: DigestFlow, recorded: boolean): DigestFlow {
  //@ ensures (inv(digest) && canRecordDigest(digest)) ==> stepQueueRequiresRecordedDigest(digest, "recordDigest", \result)
  return { phase: recorded ? "EnqueueingDigest" : "DigestCancelled" };
}

/** Story: Get a pending inbox update only while it is relevant / The sink receives only a recorded digest (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function canEnqueueDigest(digest: DigestFlow): boolean {
  return digest.phase === "EnqueueingDigest";
}

/** Story: Get a pending inbox update only while it is relevant / The sink receives only a recorded digest (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function enqueueDigest(digest: DigestFlow): DigestFlow {
  //@ ensures (inv(digest) && canEnqueueDigest(digest)) ==> stepQueueRequiresRecordedDigest(digest, "enqueueDigest", \result)
  return { phase: "DigestQueued" };
}

/** Story: Get a pending inbox update only while it is relevant / The sink receives only a recorded digest (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function stepQueueRequiresRecordedDigest(before: DigestFlow, via: string, after: DigestFlow): boolean {
  return !(after.phase === "DigestQueued") || (before.phase === "EnqueueingDigest" && via === "enqueueDigest");
}

/** Story: Get a pending inbox update only while it is relevant / The sink receives only a recorded digest (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function sometimesQueuesDigest(digest: DigestFlow): boolean {
  return digest.phase === "DigestQueued";
}

/** Story: Get a pending inbox update only while it is relevant / The sink receives only a recorded digest (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function sometimesCancelsDigest(digest: DigestFlow): boolean {
  return digest.phase === "DigestCancelled";
}

/** Story: Get a pending inbox update only while it is relevant / A queued digest is relevant only while its original content remains live and unseen in part (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function canReadQueuedDigest(digest: DigestFlow): boolean {
  return digest.phase === "DigestStarting";
}

/** Story: Get a pending inbox update only while it is relevant / A queued digest is relevant only while its original content remains live and unseen in part (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function readQueuedDigest(digest: DigestFlow, sameDigest: boolean): DigestFlow {
  //@ ensures (inv(digest) && canReadQueuedDigest(digest)) ==> stepQueueRequiresRecordedDigest(digest, "readQueuedDigest", \result)
  return { phase: sameDigest ? "ReadingQueuedItems" : "QueuedDigestObsolete" };
}

/** Story: Get a pending inbox update only while it is relevant / A queued digest is relevant only while its original content remains live and unseen in part (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function canRevalidateQueuedItems(digest: DigestFlow): boolean {
  return digest.phase === "ReadingQueuedItems";
}

/** Story: Get a pending inbox update only while it is relevant / A queued digest is relevant only while its original content remains live and unseen in part (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function revalidateQueuedItems(digest: DigestFlow, allPresent: boolean, anyExpired: boolean, anyUnseen: boolean): DigestFlow {
  //@ ensures (inv(digest) && canRevalidateQueuedItems(digest)) ==> stepQueueRequiresRecordedDigest(digest, "revalidateQueuedItems", \result)
  return { phase: allPresent && !anyExpired && anyUnseen ? "QueuedDigestNeeded" : "QueuedDigestObsolete" };
}

/** Story: Get a pending inbox update only while it is relevant / A queued digest is relevant only while its original content remains live and unseen in part (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function sometimesKeepsQueuedDigest(digest: DigestFlow): boolean {
  return digest.phase === "QueuedDigestNeeded";
}

/** Story: Get a pending inbox update only while it is relevant / A queued digest is relevant only while its original content remains live and unseen in part (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function sometimesSuppressesQueuedDigest(digest: DigestFlow): boolean {
  return digest.phase === "QueuedDigestObsolete";
}

/** Story: Get a pending inbox update only while it is relevant / Settle a reserved slot from the queue outcome (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function digestReceipt(status: string, sent: boolean): DigestReceipt {
  return sent && (status === "accepted" || status === "sent" || status === "delivered" || status === "read") ? "DigestAccepted" : (!sent && (status === "refused_not_approved" || status === "refused_opted_out" || status === "refused_person_cap" || status === "suppressed_ineligible" || status === "dropped_forgotten" || status === "dropped_leak_review" || status === "failed" || status === "expired") ? "DigestUnsent" : "AwaitingDigestReceipt");
}

/** Story: Get a pending inbox update only while it is relevant / Settle a reserved slot from the queue outcome (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function lawDigestAcceptanceNeedsTime(status: string): boolean {
  //@ ensures \result === true
  return digestReceipt(status, false) !== "DigestAccepted" && digestReceipt(status, true) !== "DigestUnsent";
}

/** Story: Get a pending inbox update only while it is relevant / Settle a reserved slot from the queue outcome (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function lawUncertainDigestKeepsItsSlot(sent: boolean): boolean {
  //@ ensures \result === true
  return digestReceipt("failed_unknown", sent) === "AwaitingDigestReceipt" && digestReceipt("parked_leak_review", sent) === "AwaitingDigestReceipt";
}

/** Story: Get a pending inbox update only while it is relevant / Recheck assistant access before claiming an immutable queued text (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function queuedDigestClaimAllowed(sameRecipient: boolean, threadCopy: boolean, boundLink: boolean, appScoped: boolean, referenceLive: boolean, allAssistantsReadable: boolean): boolean {
  return sameRecipient && (threadCopy || (boundLink && appScoped && referenceLive && allAssistantsReadable));
}

/** Story: Get a pending inbox update only while it is relevant / Recheck assistant access before claiming an immutable queued text (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function lawUnreadableQueuedLinkCannotSend(sameRecipient: boolean, boundLink: boolean, appScoped: boolean, referenceLive: boolean): boolean {
  //@ ensures \result === true
  return !queuedDigestClaimAllowed(sameRecipient, false, boundLink, appScoped, referenceLive, false);
}

/** Story: Get a pending inbox update only while it is relevant / Recheck assistant access before claiming an immutable queued text (spec/notificationDispatch.md) @throws {never} */
//@ pure
export function lawForeignQueuedDigestCannotSend(threadCopy: boolean, boundLink: boolean, appScoped: boolean, referenceLive: boolean, allAssistantsReadable: boolean): boolean {
  //@ ensures \result === true
  return !queuedDigestClaimAllowed(false, threadCopy, boundLink, appScoped, referenceLive, allAssistantsReadable);
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: DigestFlow, event: Event): boolean {
  if (event.type === "rereadItems") return canRereadItems(current, event.plannedCount, event.remainingCount);
  if (event.type === "recordDigest") return canRecordDigest(current);
  if (event.type === "enqueueDigest") return canEnqueueDigest(current);
  if (event.type === "readQueuedDigest") return canReadQueuedDigest(current);
  if (event.type === "revalidateQueuedItems") return canRevalidateQueuedItems(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: DigestFlow, event: Event): DigestFlow {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "rereadItems") return canRereadItems(current, event.plannedCount, event.remainingCount) ? rereadItems(current, event.plannedCount, event.remainingCount, event.recipientAvailable, event.destinationChanged) : current;
  if (event.type === "recordDigest") return canRecordDigest(current) ? recordDigest(current, event.recorded) : current;
  if (event.type === "enqueueDigest") return canEnqueueDigest(current) ? enqueueDigest(current) : current;
  if (event.type === "readQueuedDigest") return canReadQueuedDigest(current) ? readQueuedDigest(current, event.sameDigest) : current;
  if (event.type === "revalidateQueuedItems") return canRevalidateQueuedItems(current) ? revalidateQueuedItems(current, event.allPresent, event.anyExpired, event.anyUnseen) : current;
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
    if (type === "rereadItems") { const r0 = Object.hasOwn(raw, "plannedCount") ? raw["plannedCount"] : undefined; const p0 = typeof r0 === "number" && Number.isSafeInteger(r0) ? r0 + 0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "remainingCount") ? raw["remainingCount"] : undefined; const p1 = typeof r1 === "number" && Number.isSafeInteger(r1) ? r1 + 0 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "recipientAvailable") ? raw["recipientAvailable"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; const r3 = Object.hasOwn(raw, "destinationChanged") ? raw["destinationChanged"] : undefined; const p3 = typeof r3 === "boolean" ? r3 : undefined; if (p3 === undefined) return undefined; return { type: "rereadItems", plannedCount: p0, remainingCount: p1, recipientAvailable: p2, destinationChanged: p3 }; }
    if (type === "recordDigest") { const r0 = Object.hasOwn(raw, "recorded") ? raw["recorded"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "recordDigest", recorded: p0 }; }
    if (type === "enqueueDigest") return { type: "enqueueDigest" };
    if (type === "readQueuedDigest") { const r0 = Object.hasOwn(raw, "sameDigest") ? raw["sameDigest"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "readQueuedDigest", sameDigest: p0 }; }
    if (type === "revalidateQueuedItems") { const r0 = Object.hasOwn(raw, "allPresent") ? raw["allPresent"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "anyExpired") ? raw["anyExpired"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; const r2 = Object.hasOwn(raw, "anyUnseen") ? raw["anyUnseen"] : undefined; const p2 = typeof r2 === "boolean" ? r2 : undefined; if (p2 === undefined) return undefined; return { type: "revalidateQueuedItems", allPresent: p0, anyExpired: p1, anyUnseen: p2 }; }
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
export function parseState(x: unknown): DigestFlow | undefined {
  try {
    const parse_DigestFlow = (v: unknown): DigestFlow | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Object.keys(o0).length !== 1) return undefined; const f0_r0 = Object.hasOwn(o0, "phase") ? o0["phase"] : undefined; const f0_v0 = (f0_r0 === "DigestStarting" || f0_r0 === "ReusingDigest" || f0_r0 === "RebuildingDigest" || f0_r0 === "EnqueueingDigest" || f0_r0 === "DigestQueued" || f0_r0 === "DigestCancelled" || f0_r0 === "ReadingQueuedItems" || f0_r0 === "QueuedDigestNeeded" || f0_r0 === "QueuedDigestObsolete") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; return { phase: f0_v0 }; };
    const parsed: DigestFlow | undefined = parse_DigestFlow(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): DigestFlow {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_notificationDispatch(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError(`an integer result is ${n}, beyond 2^53, where TypeScript cannot hold it exactly`);
  return n === 0 ? 0 : n;
}
