# External single-player fallback recommendations

This library holds pure rules for serving clearly attributed out-of-network recommendations when local in-network supply is sparse. Recommendations prioritize in-network matches first, block all classifieds, jobs, and dating items from minors, enforce the Peon business firewall, forbid member PII in external queries, and bound proactive delivery volume.

## Story: Keep cold-start members engaged without leaking privacy or exposing minors

> As a member in a sparse city or niche interest pocket, I want helpful public recommendations clearly labeled as found outside The Network, without exposing my private profile or showing age-inappropriate items to minors.

### Fallback triggers only on sparse in-network supply after the wait threshold and respects member budgets

Out-of-network fallback activates only when the count of in-network candidates is below the sufficiency minimum and the wait duration has reached the fallback threshold. Every recommendation carries the attribution label `"Found outside The Network"`. A member receives at most three external recommendations per day and ten per week, and never receives them when opted out. Count each shown item in the rolling day and week. In one transaction, serialize each member's page, count current usage and apply the allowance to each item. A retry of a recorded reply spends no allowance.

A successful refresh replaces the prior items, including when it finds none. Only a failed refresh can reuse cached items, only while both the cache grace period and the item lifetime allow it, and only for callers who permit that. Recheck age, time, restrictions and reported items before serving any result. The adaptive concurrency limit applies across cities per provider on one service instance. A busy provider can decline new work.

```quint
import memberAge as Age from "./memberAge"

type ExternalRecKind =
  | ExtPublicMunicipalEvent
  | ExtPublicEvent
  | ExtClassifiedExchange
  | ExtJobOrGig
  | ExtDatingSingles

type AudienceCeiling = AudienceAllAges | AudienceAdult18 | AudienceAdult21

pure val externalAttributionLabel = "Found outside The Network"
pure val externalDefaultMinInNetwork: int = 2
pure val externalDefaultWaitHours: int = 24
pure val externalDailyMemberCap: int = 3
pure val externalWeeklyMemberCap: int = 10

pure def externalFallbackTriggered(inNetworkCount: int, minSufficient: int, waitHours: int, thresholdHours: int): bool =
  inNetworkCount >= 0
    and minSufficient > 0
    and inNetworkCount < minSufficient
    and waitHours >= thresholdHours

pure def externalFallbackBudgetAllowed(sentToday: int, sentThisWeek: int, optedOut: bool): bool =
  not(optedOut)
    and sentToday >= 0
    and sentToday < externalDailyMemberCap
    and sentThisWeek >= 0
    and sentThisWeek < externalWeeklyMemberCap

pure val sentTodayValues = Set(-1, 0, 2, 3, 4)
pure val sentThisWeekValues = Set(-1, 0, 9, 10, 11)

pure def lawFallbackRespectsBudget(sentToday: int, sentThisWeek: int, optedOut: bool): bool =
  externalFallbackBudgetAllowed(sentToday, sentThisWeek, optedOut)
    implies (not(optedOut) and sentToday < externalDailyMemberCap and sentThisWeek < externalWeeklyMemberCap)
```

### Minors receive only vetted all-ages public municipal recommendations, and Peon never reads dating items

A person under 13 receives no external recommendations. A minor aged 13 through 17 receives only `ExtPublicMunicipalEvent` items whose audience is `AudienceAllAges` and whose `vettedAllAges` check passed. An adult aged 18 through 20 never receives `AudienceAdult21` items. On `peon`, only `ExtJobOrGig` recommendations are allowed. On `slop`, only `ExtDatingSingles` recommendations are allowed. On `friends`, only public events are allowed. On `ntwrk`, every non-dating kind is allowed.

```quint
pure def externalRecAllowedForAge(kind: ExternalRecKind, audience: AudienceCeiling, vettedAllAges: bool, age: int): bool =
  if (not(Age::joinableAge(age))) false
  else if (age < Age::adultAge)
    kind == ExtPublicMunicipalEvent and audience == AudienceAllAges and vettedAllAges
  else if (audience == AudienceAdult21)
    age >= 21
  else
    true

pure def externalRecAllowedInApp(app: str, kind: ExternalRecKind): bool =
  if (app == "peon") kind == ExtJobOrGig
  else if (app == "slop") kind == ExtDatingSingles
  else if (app == "friends") kind == ExtPublicMunicipalEvent or kind == ExtPublicEvent
  else if (app == "ntwrk") kind != ExtDatingSingles
  else false

pure def externalQuerySafe(
  hasMemberName: bool,
  hasPhone: bool,
  hasEmail: bool,
  hasNeighborhood: bool,
  hasPrivateFacet: bool,
  hasEmployerExclusion: bool
): bool =
  not(hasMemberName)
    and not(hasPhone)
    and not(hasEmail)
    and not(hasNeighborhood)
    and not(hasPrivateFacet)
    and not(hasEmployerExclusion)

pure val ageValues = Set(12, 13, 17, 18, 20, 21, 35, 121)
pure val appValues = Set("ntwrk", "slop", "peon", "friends", "other")

pure def lawMinorNeverReceivesClassifiedsJobsOrDating(audience: AudienceCeiling, vettedAllAges: bool, age: int): bool =
  (age < Age::adultAge) implies (
    not(externalRecAllowedForAge(ExtClassifiedExchange, audience, vettedAllAges, age))
      and not(externalRecAllowedForAge(ExtJobOrGig, audience, vettedAllAges, age))
      and not(externalRecAllowedForAge(ExtDatingSingles, audience, vettedAllAges, age))
  )

pure def lawMinorOnlyReceivesVettedAllAgesPublicRecs(kind: ExternalRecKind, audience: AudienceCeiling, vettedAllAges: bool, age: int): bool =
  (age < Age::adultAge and externalRecAllowedForAge(kind, audience, vettedAllAges, age))
    implies (kind == ExtPublicMunicipalEvent and audience == AudienceAllAges and vettedAllAges)

pure def lawExternalQueryHasZeroPii(
  hasMemberName: bool,
  hasPhone: bool,
  hasEmail: bool,
  hasNeighborhood: bool,
  hasPrivateFacet: bool,
  hasEmployerExclusion: bool
): bool =
  (hasMemberName or hasPhone or hasEmail or hasNeighborhood or hasPrivateFacet or hasEmployerExclusion)
    implies not(externalQuerySafe(hasMemberName, hasPhone, hasEmail, hasNeighborhood, hasPrivateFacet, hasEmployerExclusion))

pure def lawPeonNeverReadsDatingExternalRec(kind: ExternalRecKind): bool =
  kind == ExtDatingSingles implies not(externalRecAllowedInApp("peon", kind))
```
