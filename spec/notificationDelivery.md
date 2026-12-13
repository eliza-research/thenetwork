# Notification delivery

The [inbox flow model](models/notify_capital.md) covers planning, checking, recording and dispatch. The scheduler reads the clock and database, then uses these rules to compute due times and apply caps. The surface picker ranks the connected assistants using the same generated policy.

## Story: Get a requested update when it is due

> As a member, I want my requested updates when they are due, even when I have reached the cap on unsolicited messages.

### Requested updates are due at once

Read the pending people in stable order, one page at a time. Process the entire page before reading the next. Advance by the last person read, including a person on hold. A new arrival behind the cursor waits for the next tick. A requested update is due when it is created. Urgent updates use the urgent delay and other updates use the digest delay. The send path still checks quiet hours and the recipient's current eligibility.

```quint
pure def inboxDueAt(createdAt: int, urgency: str, urgentDelay: int, digestDelay: int): int =
  if (urgency == "requested") createdAt
  else if (urgency == "urgent") createdAt + urgentDelay
  else createdAt + digestDelay

pure def lawRequestedIsDueAtCreation(createdAt: int, urgentDelay: int, digestDelay: int): bool =
  inboxDueAt(createdAt, "requested", urgentDelay, digestDelay) == createdAt
```

### At the weekly cap only requested updates can go out

When a digest includes a proactive item and the member has reached the cap, remove proactive items. If that leaves nothing to send, hold the digest until a slot opens. A requested-only digest uses no proactive slot.

```quint
type WeeklyDigest = KeepDigest | KeepRequested | HoldDigest

pure def digestUsesProactiveSlot(itemCount: int, requestedCount: int): bool =
  requestedCount < itemCount

pure def weeklyDigest(recentSends: int, weeklyCap: int, itemCount: int, requestedCount: int): WeeklyDigest =
  if (recentSends < weeklyCap or not(digestUsesProactiveSlot(itemCount, requestedCount))) KeepDigest
  else if (requestedCount > 0) KeepRequested
  else HoldDigest

pure def lawRequestedOnlyDigestUsesNoSlot(itemCount: int): bool =
  not(digestUsesProactiveSlot(itemCount, itemCount))

pure def lawWeeklyCapPreservesRequestedItems(recentSends: int, weeklyCap: int, itemCount: int, requestedCount: int): bool =
  (requestedCount > 0 and requestedCount <= itemCount) implies weeklyDigest(recentSends, weeklyCap, itemCount, requestedCount) != HoldDigest
```

## Story: Receive updates on a surface I use

> As a member, I want updates to point to a connected assistant only when I choose it or its recent use makes it a clear choice.

### One app's removal keeps an assistant active while another grant remains

An assistant's activity signal belongs to the person across apps. After connector approval, revocation or erasure, read the person's current grants and update the affected assistant under one serial check. Any unexpired, unrevoked grant for the same assistant with current verified ownership and permission to read updates keeps the signal active. A grant for another person, another assistant or a tool without updates does not count. If ownership cannot be checked for a potentially qualifying grant, keep the existing signal unless another grant proves activity. Each connector still reads only the updates of its own app.

```quint
type AssistantActivity = AssistantActive | AssistantInactive | AssistantUnchanged

pure def assistantGrantCounts(samePerson: bool, sameAssistant: bool, allowsUpdates: bool, live: bool): bool =
  samePerson and sameAssistant and allowsUpdates and live

pure def projectAssistantActivity(hasEligibleGrant: bool, checksComplete: bool): AssistantActivity =
  if (hasEligibleGrant) AssistantActive else if (checksComplete) AssistantInactive else AssistantUnchanged

pure def lawAnotherEligibleGrantKeepsAssistantActive(checksComplete: bool): bool =
  projectAssistantActivity(true, checksComplete) == AssistantActive

pure def lawUnverifiedGrantCannotDeactivateAssistant(hasEligibleGrant: bool): bool =
  projectAssistantActivity(hasEligibleGrant, false) != AssistantInactive

pure def lawDifferentPersonOrAssistantCannotCount(samePerson: bool, sameAssistant: bool, allowsUpdates: bool, live: bool): bool =
  (not(samePerson) or not(sameAssistant)) implies not(assistantGrantCounts(samePerson, sameAssistant, allowsUpdates, live))
```

### The text thread carries a digest one connector cannot read

One assistant link names one update reference. Its items must all belong to the same app, and each offered assistant must have a current grant for this person that permits reading updates in that app. Rank only those assistants. Use the shared text thread when the digest spans apps, the current grant lookup is unavailable, or none of the assistants can read the whole digest. Keep one digest per person per send. Check coverage again before recording and enqueueing a prepared link. Rebuild through the same rule if a grant ends before that check.

```quint
pure def assistantDigestCanLink(singleApp: bool, hasReadableAssistant: bool): bool =
  singleApp and hasReadableAssistant

pure def lawMixedDigestOrMissingGrantNeverLinks(singleApp: bool, hasReadableAssistant: bool): bool =
  (not(singleApp) or not(hasReadableAssistant)) implies not(assistantDigestCanLink(singleApp, hasReadableAssistant))
```

### An assistant link records its selected surface

Keep the push channel as the delivery target for a plain thread update. A direct assistant link records the named assistant. A button page records its first assistant, which is the one the picker selected. When that delivery expires as ignored, apply the outcome to that recorded target.

```quint
pure val primaryDigestAssistantIndex: int = 0

pure def lawNonemptyButtonPageHasPrimaryTarget(assistantCount: int): bool =
  assistantCount > 0 implies (0 <= primaryDigestAssistantIndex and primaryDigestAssistantIndex < assistantCount)
```

### Ignore inactive assistants and assistants whose links went unused twice

The automatic picker excludes an inactive assistant or one whose links went unused twice in a row. The explicit picker also falls back to the thread for those cases.

```quint
pure val maxIgnoredStreak: int = 2

pure def surfaceIsUsable(active: bool, ignoredStreak: int): bool =
  active and ignoredStreak < maxIgnoredStreak
```

### A useful assistant must lead the other surfaces

Use three points per acted-on delivery. Add two for use within fourteen days and one for an active connection. Subtract two per ignored delivery. An automatic choice needs at least three points and a lead of at least two over the runner-up, including the channel itself.

```quint
pure val surfaceRecentMs: int = 1209600000

pure def deliverySurfaceScore(acted: int, ignored: int, recentUse: bool, active: bool): int =
  acted * 3 + (if (recentUse) 2 else 0) + (if (active) 1 else 0) - ignored * 2

pure def surfaceHasClearLead(bestScore: int, otherScore: int): bool =
  bestScore >= 3 and bestScore - otherScore >= 2
```
