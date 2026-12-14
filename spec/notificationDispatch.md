# Dispatch an inbox digest

A scheduler plan is tentative until the inbox and recipient are read again. A VibeLang shell runs the generated rules through the scheduler's inbox, recipient and outbound adapters. The application and outbound queue still check recipient eligibility, consent and leak safety before delivery.

## Story: Get a pending inbox update only while it is relevant

> As a member, I want the scheduler to leave out updates I already saw or received and to send a queued digest only while its contents remain eligible for delivery.

### Re-read the planned items before recording a digest

Keep only items that remain unseen, unnotified and unexpired. A recipient who no longer allows proactive updates can still get requested items. Cancel the original plan if no items remain or the recipient is unavailable. Rebuild the digest if some items were removed, the recipient's address, channel or time zone changed, or a prepared assistant link no longer covers the item app. Reuse the original plan while its items, destination and link authority still fit. A re-read counts only what it can see: a plan names at least one item and the re-read keeps between none and all of them, so the re-read now refuses any other counts; before, the rule accepted counts the scheduler never forms, such as a negative remaining count.

```quint
type DigestPhase =
  DigestStarting | ReusingDigest | RebuildingDigest | EnqueueingDigest | DigestQueued |
  DigestCancelled | ReadingQueuedItems | QueuedDigestNeeded | QueuedDigestObsolete
type DigestFlow = { phase: DigestPhase }
pure val initial: DigestFlow = { phase: DigestStarting }

pure def inboxItemStillPending(seen: bool, notified: bool): bool = not(seen) and not(notified)

pure def inboxItemExpired(hasExpiry: bool, expiresAt: int, at: int): bool =
  hasExpiry and expiresAt <= at

pure def inboxItemDigestible(seen: bool, notified: bool, hasExpiry: bool, expiresAt: int, at: int): bool =
  inboxItemStillPending(seen, notified) and not(inboxItemExpired(hasExpiry, expiresAt, at))

pure def lawExpiredItemLeavesTheDigest(seen: bool, notified: bool, expiresAt: int, at: int): bool =
  (expiresAt <= at) implies not(inboxItemDigestible(seen, notified, true, expiresAt, at))

pure def inboxItemAllowedForRecipient(requested: bool, proactiveAllowed: bool): bool = requested or proactiveAllowed

pure def rereadCountsPossible(plannedCount: int, remainingCount: int): bool =
  plannedCount >= 1 and remainingCount >= 0 and remainingCount <= plannedCount

pure def canRereadItems(digest: DigestFlow, plannedCount: int, remainingCount: int): bool =
  digest.phase == DigestStarting and rereadCountsPossible(plannedCount, remainingCount)
pure def rereadItems(digest: DigestFlow, plannedCount: int, remainingCount: int, recipientAvailable: bool, destinationChanged: bool): DigestFlow =
  { phase:
    if (remainingCount == 0 or not(recipientAvailable)) DigestCancelled
    else if (remainingCount == plannedCount and not(destinationChanged)) ReusingDigest
    else RebuildingDigest }

pure def lawMissingRecipientCancels(plannedCount: int, remainingCount: int, destinationChanged: bool): bool =
  rereadItems(initial, plannedCount, remainingCount, false, destinationChanged).phase == DigestCancelled
```

### Respect the member's settings in every source app

The member who carries the digest on a shared line does not grant permission for a different app. Check current membership, consent and safety state in the carrier and each source app. A pause holds proactive items from that app. The member can still receive requested items. Filter at planning and refresh. Recheck the complete set before committing it and before the provider claims it. If an item loses permission after the text is fixed, withhold the whole text.

```quint
pure def digestAppAllowsItem(active: bool, paused: bool, requested: bool): bool =
  active and inboxItemAllowedForRecipient(requested, not(paused))

pure def lawPausedAppRequiresARequest(active: bool): bool =
  not(digestAppAllowsItem(active, true, false)) and digestAppAllowsItem(active, true, true) == active

pure def lawInactiveAppCannotNotify(paused: bool, requested: bool): bool =
  not(digestAppAllowsItem(false, paused, requested))
```

### The sink receives only a recorded digest

Record the final plan before asking the sink to enqueue it. The store locks the selected items and requires every item to belong to the recipient and remain unseen, unnotified and unexpired at recording. It rejects repeated IDs and overlapping claims. A recording rejection cancels that plan, using its final delivery ID. Count the plan as queued only after the sink accepts it. A digest that counts toward the weekly cap is recorded only while the person's counted messages of the last seven days, read under a lock of that person, are under the cap; otherwise the plan is cancelled and its items stay pending. Changed 2026-11-21: the cap was checked only when the plan was made, so two overlapping scheduler replicas could each record a counting digest and pass the cap (SD-150, found by the notify_capital model).

```quint
pure def digestItemSetCanBeRecorded(itemCount: int, pendingOwnedCount: int): bool =
  itemCount > 0 and itemCount == pendingOwnedCount

pure def digestWithinWeeklyCap(countsTowardCap: bool, countedSends: int, weeklyCap: int): bool =
  not(countsTowardCap) or countedSends < weeklyCap

pure def lawRecordedCountingDigestStaysUnderCap(countedSends: int, weeklyCap: int): bool =
  digestWithinWeeklyCap(true, countedSends, weeklyCap) implies countedSends + 1 <= weeklyCap

pure def canRecordDigest(digest: DigestFlow): bool =
  digest.phase == ReusingDigest or digest.phase == RebuildingDigest
pure def recordDigest(digest: DigestFlow, recorded: bool): DigestFlow =
  { phase: if (recorded) EnqueueingDigest else DigestCancelled }

pure def canEnqueueDigest(digest: DigestFlow): bool = digest.phase == EnqueueingDigest
pure def enqueueDigest(digest: DigestFlow): DigestFlow = { phase: DigestQueued }

pure def stepQueueRequiresRecordedDigest(before: DigestFlow, via: str, after: DigestFlow): bool =
  after.phase == DigestQueued implies (before.phase == EnqueueingDigest and via == "enqueueDigest")

pure def sometimesQueuesDigest(digest: DigestFlow): bool = digest.phase == DigestQueued
pure def sometimesCancelsDigest(digest: DigestFlow): bool = digest.phase == DigestCancelled
```

### A queued digest is relevant only while its original content remains live and unseen in part

The recorded item-set ID must still identify the queued digest. Every recorded item must still exist and be unexpired. If all items have been seen, suppress the digest. Seeing only some items keeps the complete queued text eligible, provided every original item still exists and is unexpired.

```quint
pure def canReadQueuedDigest(digest: DigestFlow): bool = digest.phase == DigestStarting
pure def readQueuedDigest(digest: DigestFlow, sameDigest: bool): DigestFlow =
  { phase: if (sameDigest) ReadingQueuedItems else QueuedDigestObsolete }

pure def canRevalidateQueuedItems(digest: DigestFlow): bool = digest.phase == ReadingQueuedItems
pure def revalidateQueuedItems(digest: DigestFlow, allPresent: bool, anyExpired: bool, anyUnseen: bool): DigestFlow =
  { phase: if (allPresent and not(anyExpired) and anyUnseen) QueuedDigestNeeded else QueuedDigestObsolete }

pure def sometimesKeepsQueuedDigest(digest: DigestFlow): bool = digest.phase == QueuedDigestNeeded
pure def sometimesSuppressesQueuedDigest(digest: DigestFlow): bool = digest.phase == QueuedDigestObsolete
```

### Settle a reserved slot from the queue outcome

Recording a digest in the persistent queue reserves its slot. Until the provider accepts the text, the reservation cannot teach the scheduler that the member acted on or ignored it. Reconcile with the durable queue before the outcome sweep. Acceptance opens the response window at the provider timestamp. A definitive refusal or expiry releases the slot. Keep the item readable and its dispatch identity spent. A retry, staff hold, unknown result or missing acceptance time keeps the reservation.

```quint
type DigestReceipt = AwaitingDigestReceipt | DigestAccepted | DigestUnsent

pure def digestReceipt(status: str, sent: bool): DigestReceipt =
  if (sent and (status == "accepted" or status == "sent" or status == "delivered" or status == "read")) DigestAccepted
  else if (not(sent) and (status == "refused_not_approved" or status == "refused_opted_out" or status == "refused_person_cap"
    or status == "suppressed_ineligible" or status == "dropped_forgotten" or status == "dropped_leak_review"
    or status == "failed" or status == "expired")) DigestUnsent
  else AwaitingDigestReceipt

pure def lawDigestAcceptanceNeedsTime(status: str): bool =
  digestReceipt(status, false) != DigestAccepted and digestReceipt(status, true) != DigestUnsent

pure def lawUncertainDigestKeepsItsSlot(sent: bool): bool =
  digestReceipt("failed_unknown", sent) == AwaitingDigestReceipt and
    digestReceipt("parked_leak_review", sent) == AwaitingDigestReceipt
```

### Recheck assistant access before claiming an immutable queued text

The provider can claim a queued digest only for its recorded recipient. A text showing the recorded items in the thread needs no assistant grant. A text containing a handoff must match the recorded body, have an unexpired reference, and cover exactly one app. Every assistant offered by that text must still have a readable grant for that recipient in the digest app. When any of these checks fails, withhold the stored text and leave unseen items available in the inbox. A stored text without render evidence can proceed only if its body matches the plain thread digest.

```quint
pure def queuedDigestClaimAllowed(sameRecipient: bool, threadCopy: bool, boundLink: bool, appScoped: bool, referenceLive: bool, allAssistantsReadable: bool): bool =
  sameRecipient and (threadCopy or (boundLink and appScoped and referenceLive and allAssistantsReadable))

pure def lawUnreadableQueuedLinkCannotSend(sameRecipient: bool, boundLink: bool, appScoped: bool, referenceLive: bool): bool =
  not(queuedDigestClaimAllowed(sameRecipient, false, boundLink, appScoped, referenceLive, false))

pure def lawForeignQueuedDigestCannotSend(threadCopy: bool, boundLink: bool, appScoped: bool, referenceLive: bool, allAssistantsReadable: bool): bool =
  not(queuedDigestClaimAllowed(false, threadCopy, boundLink, appScoped, referenceLive, allAssistantsReadable))
```

Conformance. test/fixtures/notificationDispatchWorker.ts runs the Notifier on the Postgres inbox, one person for each key. The first event selects the flow. For rereadItems the worker adds the planned items, holds the re-read of the items, applies the event to the inbox (seen items, no recipient, a new number), and then holds the rebuild, the delivery record and the enqueue. Each held effect is the phase. A failed record is an item that the person saw after the re-read. For readQueuedDigest the worker records a digest with two items, holds stillNeeded on its read of the items, and the revalidation event erases an item, makes one expire, or marks the items seen.
