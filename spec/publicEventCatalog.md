# Publish current public event supply

[Stories F9 and F13](product/stories.md#story-f9--keep-a-standing-intent) use public listings as matching evidence. The pilot catalog reads the [NYC Parks public events dataset](https://data.cityofnewyork.us/City-Government/NYC-Parks-Public-Events-Upcoming-14-Days/w3wp-dpdi). A separate ingest role writes the catalog. The app and Observatory read it. A catalog row never represents a member, private calendar, or guest list.

## Story: Find a current public event

> As a member, I want the Network to use a real public listing when it looks for something to do.

### Use only an upcoming event from the allowed in-person supply

Use the Parks listing when the link names the official Parks event, the time and location are known, and the feed does not label the event online or aimed at children. The listing is in the next fourteen days. Keep the title, venue, location, date, categories and source link. The shell rejects ambiguous local times and does not store descriptions, contact details or registration information. The shell can read explicit age evidence from an official Parks description. Save only the stated minimum age and whether it explicitly opens the event to all ages. Apply the higher minimum from the listing or description to solo requests, matching and booking. A standalone affirmative statement with no other age conditions can supply the all-ages label. A stated minimum age or conflicting age condition cannot supply it. Keep the existing category label when the description supplies no age evidence. Carry only the restrictive numeric minimum into the listing revision for matching and booking. The all-ages evidence from a description is for solo suggestions only.

```quint
pure val publicEventHorizonDays = 14

pure def publicEventWindowUsable(asOf: int, startsAt: int, endsAt: int): bool =
  startsAt > asOf and startsAt <= asOf + publicEventHorizonDays * 86400000 and endsAt > startsAt

pure def publicEventAllowed(officialLink: bool, publicPlace: bool, online: bool, youth: bool, asOf: int, startsAt: int, endsAt: int): bool =
  officialLink and publicPlace and not(online) and not(youth) and publicEventWindowUsable(asOf, startsAt, endsAt)
```

### A successful complete scan replaces the previous source and expires if refresh stops

Publish a complete scan atomically, with one row per source id. Accept only a full HTTP 200 response with no redirect or range marker, containing valid UTF-8 JSON in at most 8 MiB and fewer than 5,000 rows. Every row must carry the source id field and at least one known listing field. A recognizable row can still be ineligible, such as a listing with no start time. A complete empty array can replace a previous publication. A partial, oversized, truncated or failed scan leaves the last publication and its timestamp in place. A scan started earlier cannot replace a newer scan. The daily source is usable for two days after a successful scan. The shell reads only the requested city's current published listings. Republishing identical events does not change matching evidence.

```quint
pure val publicEventFreshDays = 2
pure val publicEventScanMaxBytes = 8 * 1024 * 1024
pure val publicEventScanRowLimit = 5000
pure val responseStatusValues = Set(200, 206, 299, 503)
pure val bytesReadValues = Set(0, 1, publicEventScanMaxBytes, publicEventScanMaxBytes + 1)
pure val rowsReadValues = Set(0, 1, publicEventScanRowLimit - 1, publicEventScanRowLimit)

pure def publicEventScanResponseAllowed(responseStatus: int, rangeMarked: bool, redirected: bool): bool =
  responseStatus == 200 and not(rangeMarked) and not(redirected)

pure def publicEventScanComplete(bytesRead: int, rowsRead: int, allRowsRecognizable: bool): bool =
  0 < bytesRead and bytesRead <= publicEventScanMaxBytes and 0 <= rowsRead and rowsRead < publicEventScanRowLimit and allRowsRecognizable

pure def lawPartialEventScanCannotPublish(redirected: bool): bool =
  not(publicEventScanResponseAllowed(206, false, redirected)) and not(publicEventScanResponseAllowed(200, true, redirected))

pure def publicEventPublicationNewer(seen: bool, checkedAt: int, incomingAt: int): bool =
  not(seen) or incomingAt > checkedAt

pure def publicEventCatalogFresh(checkedAt: int, asOf: int): bool =
  checkedAt <= asOf and checkedAt + publicEventFreshDays * 86400000 > asOf

pure def lawCatalogExpiresAtLimit(checkedAt: int): bool =
  not(publicEventCatalogFresh(checkedAt, checkedAt + publicEventFreshDays * 86400000))
```

### A source id identifies a single normalized listing in each scan

Keep one copy of identical normalized listings with the same source id. If two eligible rows for the same id disagree on the published listing fields, reject the scan and retain the prior publication and timestamp.

```quint
pure def publicEventDuplicateAllowed(previousPresent: bool, sameListing: bool): bool =
  not(previousPresent) or sameListing

pure def lawConflictingPublicEventRowsCannotPublish(sameListing: bool): bool =
  not(sameListing) implies not(publicEventDuplicateAllowed(true, sameListing))
```

### A contact or booking uses the same current listing that entered review

A change to the listed event, venue or time invalidates a pending opportunity. Require every participant to be an adult and meet any higher minimum age given in the listing, such as 21+. Recheck the bound listing, age, category choice and event format before reviewer approval, while sending invitations, and before booking. Use that listing's venue, time and official link when confirming a co-attendance. A solo event suggestion can include the same public link. Independent consent and the usual review and dispatch rules still apply.

```quint
pure def publicEventRevisionMatches(bound: str, available: str): bool = bound != "" and bound == available

pure def publicEventMemberAllowsMatch(adult: bool, minimumAgeMet: bool, categoryAllowed: bool, eventFormatAllowed: bool): bool =
  adult and minimumAgeMet and categoryAllowed and eventFormatAllowed

pure def lawEventMinimumAgeAppliesToAdults(categoryAllowed: bool, eventFormatAllowed: bool): bool =
  not(publicEventMemberAllowsMatch(true, false, categoryAllowed, eventFormatAllowed))
```

### A queued event contact still needs the reviewed listing at final claim

Recheck the exact published listing and each active participant's adult eligibility, listing minimum age, category choice and event format when claiming a queued invitation, booking confirmation or reminder. Use the persisted opportunity and message to bind this check. Read the current catalog under the lock that serializes publication with the outbound claim. A moved, expired or removed listing cannot authorize the old contact. A cancellation or unrelated message follows its own claim rules.

```quint
pure def publicEventClaimAllowed(sameListing: bool, exactContact: bool, participantsEligible: bool): bool =
  sameListing and exactContact and participantsEligible

pure def lawMovedPublicEventCannotAuthorizeClaim(exactContact: bool, participantsEligible: bool): bool =
  not(publicEventClaimAllowed(false, exactContact, participantsEligible))
```

### A closed event opportunity without contact does not use a matching slot

After an unsent public event opportunity closes, it is no longer an active duplicate or a charged introduction. A corrected listing can become a new opportunity that needs its own review. The existing limits still apply to a review rejection and to recorded contacts.

```quint
pure def closedPublicEventIsUnsent(bound: bool, closed: bool, contacted: bool): bool =
  bound and closed and not(contacted)
```

### The send guard allows the exact official link in a booked confirmation

The contact check may allow the current listing's exact official link once, as the last line of a confirmation for that booked opportunity, to a participant who consented. Private facts, canaries and all other contact details still go through the normal checks.

```quint
pure def publicBookedEventLinkAllowed(booked: bool, consenting: bool, exactFinalLine: bool): bool =
  booked and consenting and exactFinalLine
```

## Story: Keep the deployed catalog current

> As an operator, I want the deployed backend to refresh the public catalog on its own, so event suggestions do not go stale after the first import.

### The backend scans once a day, at most one process at a time, and waits after a failed attempt

Each scheduled round of the deployed backend starts a scan when no scan has succeeded yet, or the last successful scan is at least one day old, and this process has not attempted a scan in the last hour. The shell holds a database session lock for the whole scan and skips the round when another process holds it, so two processes never scan at the same time. A failed scan keeps the last publication and its timestamp; the next attempt waits for the retry interval. The refresh interval is shorter than the freshness limit, so one missed day does not expire the catalog. Changed (2026-11-22): the catalog was refreshed only by hand -> each round refreshes it when it is a day old, because it went stale within two days of the last import.

```quint
pure val publicEventRefreshMs = 86400000
pure val publicEventRetryMs = 3600000

pure def publicEventRefreshDue(published: bool, checkedAt: int, attempted: bool, attemptedAt: int, asOf: int): bool =
  (not(published) or asOf - checkedAt >= publicEventRefreshMs) and (not(attempted) or asOf - attemptedAt >= publicEventRetryMs)

pure def lawRefreshDueBeforeCatalogExpires(checkedAt: int): bool =
  publicEventRefreshDue(true, checkedAt, false, 0, checkedAt + publicEventRefreshMs) and
    publicEventCatalogFresh(checkedAt, checkedAt + publicEventRefreshMs)

pure def lawRecentAttemptWaits(published: bool, checkedAt: int, attemptedAt: int): bool =
  not(publicEventRefreshDue(published, checkedAt, true, attemptedAt, attemptedAt + publicEventRetryMs - 1))
```
