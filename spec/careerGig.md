# Career short-term gig policy

This library holds pure rules for paid short-term gigs on peon.biz. Gigs are strictly for verified adults, require a positive disclosed rate within unit bounds, run over a bounded time window, and apply extra trust checks for work inside a private home.

## Story: Match verified adults to paid short-term gigs safely

> As an adult Career member, I want short-term gigs to disclose clear pay, fit a valid time window, exclude minors and unpaid asks, and protect workers from unvetted private-home requests.

### Every gig states a paid rate within unit bounds and a valid slot count

Fixed gigs pay between 25 and 50,000 US dollars (2,500 to 5,000,000 cents). Hourly gigs pay between 15 and 500 US dollars per hour (1,500 to 50,000 cents). Daily gigs pay between 100 and 4,000 US dollars per day (10,000 to 400,000 cents). Unpaid or zero-rate gigs are always refused. A gig posting holds between 1 and 20 worker slots.

```quint
import memberAge as Age from "./memberAge"
import qualityAndLeague as Quality from "./qualityAndLeague"

type GigRateUnit = GigFixed | GigHourly | GigDaily

pure val gigFixedMinCents: int = 2500
pure val gigFixedMaxCents: int = 5000000
pure val gigHourlyMinCents: int = 1500
pure val gigHourlyMaxCents: int = 50000
pure val gigDailyMinCents: int = 10000
pure val gigDailyMaxCents: int = 400000
pure val gigSlotsMin: int = 1
pure val gigSlotsMax: int = 20
pure val gigDraftTtlMs: int = 900000

pure def gigRateAllowed(unit: GigRateUnit, rateCents: int): bool =
  match unit {
    | GigFixed => rateCents >= gigFixedMinCents and rateCents <= gigFixedMaxCents
    | GigHourly => rateCents >= gigHourlyMinCents and rateCents <= gigHourlyMaxCents
    | GigDaily => rateCents >= gigDailyMinCents and rateCents <= gigDailyMaxCents
  }

pure def gigSlotsAllowed(slots: int): bool =
  slots >= gigSlotsMin and slots <= gigSlotsMax

pure val rateCentsValues = Set(-100, 0, 1499, 1500, 2500, 10000, 50000, 400000, 5000000, 5000001)
pure val slotsValues = Set(0, 1, 5, 20, 21)

pure def lawUnpaidGigRefused(unit: GigRateUnit, rateCents: int): bool =
  rateCents <= 0 implies not(gigRateAllowed(unit, rateCents))
```

### A gig window ends more than two hours in the future and spans at most fourteen days

A gig window is valid only when `nowMs` is non-negative, `startMs` is at or after `nowMs`, `endMs` is strictly after `startMs`, `endMs` is more than two hours after `nowMs`, and the duration from `startMs` to `endMs` is at most fourteen days. An urgent gig starting within twenty-four hours uses a four-hour probe lifetime; other gigs use a twelve-hour probe lifetime.

```quint
pure val gigMinLeadMs: int = 7200000
pure val gigMaxWindowMs: int = 1209600000
pure val gigUrgentLeadMs: int = 86400000
pure val gigShortProbeTtlMs: int = 14400000
pure val gigStandardProbeTtlMs: int = 43200000

pure def gigWindowValid(nowMs: int, startMs: int, endMs: int): bool =
  nowMs >= 0
    and startMs >= nowMs
    and endMs > startMs
    and endMs > nowMs + gigMinLeadMs
    and endMs - startMs <= gigMaxWindowMs

pure def gigProbeTtlMs(nowMs: int, startMs: int): int =
  if (startMs - nowMs <= gigUrgentLeadMs) gigShortProbeTtlMs else gigStandardProbeTtlMs

pure val nowMsValues = Set(0, 1000000000)
pure val startMsValues = Set(0, 1000000000, 1003600000, 1100000000)
pure val endMsValues = Set(0, 1000000000, 1007200000, 1007200001, 2209600000, 2500000000)

pure def lawExpiredGigWindowNeverMatches(nowMs: int, startMs: int, endMs: int): bool =
  endMs <= nowMs implies not(gigWindowValid(nowMs, startMs, endMs))

pure def lawGigProbeTtlPositive(nowMs: int, startMs: int): bool =
  gigProbeTtlMs(nowMs, startMs) > 0
```

### Only verified reliable scam-free adults may post or take a gig, and private homes require established trust

Both gig posters and gig workers must have a usable adult age (`matchableAge`), a verified phone, an active account, a reliability tier of `RelOk` or `RelConfirmRequired`, and no scam flag. A gig inside a private home additionally requires the poster to hold established trust.

```quint
pure def gigPosterEligible(
  age: int,
  phoneVerified: bool,
  activeAccount: bool,
  reliability: Quality::ReliabilityTier,
  scamFree: bool,
  privateHome: bool,
  establishedTrust: bool
): bool =
  Age::matchableAge(age)
    and phoneVerified
    and activeAccount
    and (reliability == Quality::RelOk or reliability == Quality::RelConfirmRequired)
    and scamFree
    and (not(privateHome) or establishedTrust)

pure def gigWorkerEligible(
  age: int,
  phoneVerified: bool,
  activeAccount: bool,
  reliability: Quality::ReliabilityTier,
  scamFree: bool
): bool =
  Age::matchableAge(age)
    and phoneVerified
    and activeAccount
    and (reliability == Quality::RelOk or reliability == Quality::RelConfirmRequired)
    and scamFree

pure val ageValues = Set(12, 13, 17, 18, 25, 65, 121)

pure def lawMinorNeverPostsOrTakesGig(
  age: int,
  phoneVerified: bool,
  activeAccount: bool,
  reliability: Quality::ReliabilityTier,
  scamFree: bool,
  privateHome: bool,
  establishedTrust: bool
): bool =
  (age < Age::adultAge) implies (
    not(gigPosterEligible(age, phoneVerified, activeAccount, reliability, scamFree, privateHome, establishedTrust))
      and not(gigWorkerEligible(age, phoneVerified, activeAccount, reliability, scamFree))
  )

pure def lawPrivateHomeGigRequiresEstablishedTrust(
  age: int,
  phoneVerified: bool,
  activeAccount: bool,
  reliability: Quality::ReliabilityTier,
  scamFree: bool
): bool =
  not(gigPosterEligible(age, phoneVerified, activeAccount, reliability, scamFree, true, false))
```
