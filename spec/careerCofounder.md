# Career cofounder matching

## Story: Meet another member who wants a cofounder

> As a Career member, I want to meet an eligible peer who also asked for a cofounder.

### Two eligible peers must share a home market or both opt in to remote matching

Career admits a peer to the [Cofounder lane](matchLane.md) from a current, explicit cofounder intent in that member's Career membership. Job postings and general professional goals do not give this permission. Each peer must permit professional introductions and one-to-one meetings, have room for contact, and have no open opportunity. Peers must either share a home market or both explicitly opt in to remote cofounder matching (`firstRemoteOk and secondRemoteOk`). The engine also applies its shared adult, hold, pause, block, and reciprocal fit rules.

```quint
pure def careerCofounderMayProfile(appMember: bool, jobSeat: bool, currentIntent: bool, professionalOptIn: bool, acceptsOneToOne: bool, contactOpen: bool, noOpenOpportunity: bool): bool =
  appMember and not(jobSeat) and currentIntent and professionalOptIn and acceptsOneToOne and contactOpen and noOpenOpportunity

pure def careerCofounderMayPair(firstEligible: bool, secondEligible: bool, sameMarket: bool, firstRemoteOk: bool, secondRemoteOk: bool): bool =
  firstEligible and secondEligible and (sameMarket or (firstRemoteOk and secondRemoteOk))

pure def lawCofounderRequiresTwoEligiblePeers(
  appMember: bool, jobSeat: bool, currentIntent: bool, professionalOptIn: bool,
  acceptsOneToOne: bool, contactOpen: bool, noOpenOpportunity: bool,
  secondEligible: bool, sameMarket: bool, firstRemoteOk: bool, secondRemoteOk: bool
): bool =
  careerCofounderMayPair(
    careerCofounderMayProfile(appMember, jobSeat, currentIntent, professionalOptIn, acceptsOneToOne, contactOpen, noOpenOpportunity),
    secondEligible, sameMarket, firstRemoteOk, secondRemoteOk
  ) implies (
    appMember and not(jobSeat) and currentIntent and professionalOptIn and acceptsOneToOne
      and contactOpen and noOpenOpportunity and secondEligible and (sameMarket or (firstRemoteOk and secondRemoteOk))
  )

pure def lawCrossMarketCofounderRequiresMutualRemoteOptIn(
  firstEligible: bool, secondEligible: bool, firstRemoteOk: bool, secondRemoteOk: bool
): bool =
  (not(firstRemoteOk) or not(secondRemoteOk))
    implies not(careerCofounderMayPair(firstEligible, secondEligible, false, firstRemoteOk, secondRemoteOk))
```

The bounded search reads same-app, matchable work context. Job-intake data stays in Hire. Only [permitted lane evidence](memberStanding.md) affects standing. A shared goal alone supplies no skill or offer. The engine's reciprocal fit rule, not this definition, lets a pair pass only when both peers receive useful work from the other.

A proposal retains both source intent references for revalidation. It has no job seat, employer summary, warm-path intermediary, or alternate participant. It goes to review by the judge, or by staff for an exception, before any probe. Changed (owner decision 2026-11-22, D15 to D17): it went to human review; now the review judge decides and staff decide only the items that the judge holds. Each peer must agree to the proposed introduction before reveal. The hiring rubric applies to Hire.
