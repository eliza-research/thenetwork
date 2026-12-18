# Relationship lanes

A lane is one kind of relationship: a friend, a date, a cofounder, an introduction, a hire, a mentor or an investor. This library gives each lane its shape, its sides, its private standing offset and its one table of limits. It also says which app offers which lane. The [reciprocal pair value](pairValue.md) supplies the pair arithmetic that each lane uses.

The engine shell supplies, for each membership in a pair check, the integer `PairSide`: the utility of the other member, the private standing and its uncertainty, and the exchange value. The shell extracts memberships from each app pack. The pack still owns consent: its ontology lanes in `packages/engine/src/pack.ts` are opt-in categories, not relationship lanes. The shell keeps every hard pair rule (the [friend introduction age rule](friendIntroAge.md), blocks, holds, pauses, geography) in its one pair gate, and calls `lanePairValue` only for a pair that passes that gate. Standing is private: it never appears in member-facing text, explanations or relay. The flow models are the [matching engine](models/matching_engine.md) and the [candidate pool](models/candidate_pool.md). The product stories are [Story F11](product/stories.md#story-f11--consider-a-one-to-one-introduction), [Story F12](product/stories.md#story-f12--join-a-small-group) and [Story F33](product/stories.md#story-f33--choose-a-hiring-introduction).

## Story: Peers meet as equals

> As a member who looks for a friend, a date, a cofounder or an introduction, I want to meet people near my own standing who want me as much as I want them.

### Each lane is a peer lane or a two-sided lane

Friend, Love, Cofounder and Intro are peer lanes: each member is a Peer, and either member can give and receive. Hire, Gig, Mentor, Invest and Exchange are two-sided lanes: one member is Offering (an employer seat, a gig poster, a mentor, an investor, or an exchange provider) and the other is Seeking (a candidate, a gig worker, a mentee, a founder, or an exchange seeker). Love keeps mutual preference pools as a hard rule in the shell; inside a pool the two members are peers.

```quint
import pairValue.* from "./pairValue"

type MatchLane = Friend | Love | Cofounder | Intro | Hire | Gig | Mentor | Invest | Exchange
type LaneShape = Peers | TwoSided
type LaneSide = Peer | Offering | Seeking

pure def laneShape(lane: MatchLane): LaneShape =
  match lane {
    | Friend => Peers
    | Love => Peers
    | Cofounder => Peers
    | Intro => Peers
    | Hire => TwoSided
    | Gig => TwoSided
    | Mentor => TwoSided
    | Invest => TwoSided
    | Exchange => TwoSided
  }
```

### Two members pair only on compatible sides of the same lane

A peer lane pairs two Peers. A two-sided lane pairs one Offering member with one Seeking member. Two employers, two candidates, or a Peer in a two-sided lane never pair. Compatibility does not depend on which member asks.

```quint
pure def laneSidesCompatible(lane: MatchLane, side: LaneSide, other: LaneSide): bool =
  if (laneShape(lane) == Peers) side == Peer and other == Peer
  else (side == Offering and other == Seeking) or (side == Seeking and other == Offering)

pure def lawLaneSidesSymmetric(lane: MatchLane, laneNearRole: LaneSide, laneFarRole: LaneSide): bool =
  laneSidesCompatible(lane, laneNearRole, laneFarRole) iff laneSidesCompatible(lane, laneFarRole, laneNearRole)
```

### Every lane keeps its rules and bounds in one table

Standing runs from 0 to `standingCeiling` (100). The uncertainty of a standing runs from 0 to `standingUncertaintyCeiling` (20); a new member has the widest uncertainty, which widens the parity band and never narrows it. These two ceilings are scale decisions, not tuning knobs.

The table below is the starting table. Each number is a decision. Change a number only with measured evidence from the same command and seeds before and after. The `matching` sim block (planted worlds, with the brute-force oracle) and the per-app worlds give the measurements.

| Lane | utilityFloor | parityBand | parityFreeGap | penalty per point | balance | exchangeFloor | tolerance % | offset | weeklyCapacity | searchLimit | searchBudget | circle min/max/pairFloor |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Friend | 150 | 100 | 100 | 0 | no | 0 | 100 | 0 | 3 | 12 | 600 | 3/6/150 |
| Love | 350 | 15 | 10 | 10 | no | 0 | 100 | 0 | 2 | 10 | 600 | 0/0/0 |
| Cofounder | 400 | 20 | 8 | 10 | yes | 200 | 50 | 0 | 2 | 10 | 600 | 0/0/0 |
| Intro | 350 | 20 | 8 | 10 | yes | 200 | 50 | 0 | 3 | 12 | 600 | 3/6/400 |
| Hire | 400 | 22 | 5 | 15 | no | 0 | 100 | 0 | 3 | 10 | 600 | 0/0/0 |
| Gig | 300 | 45 | 20 | 4 | no | 0 | 100 | 0 | 5 | 10 | 600 | 0/0/0 |
| Mentor | 350 | 15 | 5 | 10 | no | 0 | 100 | 25 | 2 | 8 | 400 | 0/0/0 |
| Invest | 400 | 15 | 5 | 15 | no | 0 | 100 | 0 | 2 | 8 | 400 | 0/0/0 |
| Exchange | 250 | 100 | 100 | 0 | no | 0 | 100 | 0 | 5 | 12 | 600 | 0/0/0 |

- **Utility floor.** Decision: each member must get at least this much from the other, so a pair is never one-sided. The work lanes (Cofounder, Hire, Invest) ask for more than the social lanes. The acceptance rate of the two sides of approved probes tunes it; a floor that refuses pairs that both sides accept in the per-app worlds is too high.
- **Friend floors: a friend pair needs no shared stated interest.** Decision (2026-11-16): the Friend utility floor and the Friend circle pair floor are both 150, not 300 and 350. Proximity, a shared schedule and an activity that anyone can share (a dinner, a coffee) are enough for a friendship. Friend weighs affinity 6, complement 1 and closeness 2, and friends.help supplies no pack value, so a member who shares no stated interest and covers none of the other member's seeks gets at most 2 x 1000 / 9 = 222, and a typical neighbour gets about 150 from closeness alone. Floors of 300 and 350 therefore refused every such pair, which is about half of the pairs within 30 minutes of each other, and the weekly planner could not seat the neighbours at a dinner or coffee table. Measured with `sim --only friendship` (pinned seeds 5 to 8, 8 weeks, 400 personas), all runs on one copy of the tree that differ only in the step named, one step at a time. Values: repeat-meetup rate (gate 30% or more), V14 (gate 0.75x oracle 42.1% and 1.75x random 17.0%), lowest borough ratio (gate 0.7) with its worst seed, friendship forming against random (gate 2x), harm against random (gate 0.5x):
  - Before (300 and 350, planner of e53fe984): 27.1%, 21.8%, 0.70 (worst seed 0.41), 2.4x, 0.27x. 26 of 29 gates pass.
  - Utility floor 300 to 150 only: 20.6%, 23.6%, 0.58 (0.44), 2.0x, 0.37x. 25 of 29. A lower utility floor alone gives more pairs to the pair stage, but the tables still need the circle pair floor 350, so the planner seats fewer familiar groups.
  - Circle pair floor 350 to 150 only (utility floor 150): 27.4%, 36.1%, 0.85 (0.68), 3.8x, 0.48x. 28 of 29.
  - The planner keeps the largest valued subset of a crew or a repeat group (planner change, no spec number): 29.7%, 36.3%, 0.83 (0.47), 4.5x, 0.48x. 28 of 29.
  - The planner's repeat window 10 to 14 days (planner change, no spec number): 30.5%, 37.3%, 0.80 (0.63), 4.0x, 0.48x. 29 of 29. This is the shipped state.
  - Both floors at another value with the shipped planner: 100 gave 28.2%, 37.5%, 0.73 (0.52), 4.6x, 0.42x (28 of 29); 200 gave 21.5%, 27.7%, 0.62 (0.21), 2.9x, 0.43x (26 of 29); 250 gave 27.2%, 26.2%, 0.76 (0.44), 3.1x, 0.46x (26 of 29). Only 150 passes every gate.
  The margins are small: repeat passes by 0.5 points and harm is 0.48x against 0.5x. Harm events rise with the number of meetups (0.27x to 0.48x). On the tuning seeds 1 to 4 (`packages/sim/src/apps/friendship/cli.ts --seeds 1-4`), the shipped state gives repeat 28.2%, V14 37.3%, borough 0.83 and harm 0.61x, against 19.4%, 20.4%, 0.82 and 0.28x before; repeat and harm do not reach their gates there.
  The Friend lane also serves ntwrk social pairs, social events, social groups and newcomer welcome circles. On the ntwrk planted worlds (`sim --only matching --quick --matching-pack ntwrk`), 300 and 350 against 150 and 150 gave the same 276 pairs, 6 groups, 110 circles, standing correlation 0.800 and worse-side utility 583.2; ARI 0.660 to 0.661, purity 0.754 to 0.755, pair precision 0.584 to 0.586; touches per profile at N 1,000 116.0 to 167.4 (checks 15.6 to 15.7). On the network consent arms (21 days, seeds 1 to 3), meetings went from 130 to 158 (gate more than 140), held plans from 0,0,0 to 0,0,2, everyone-yes 0.858 to 0.857, invite-yes 0.929 to 0.926, and the judge found 0 invariants at 150 (at 300 and 350, seed 1 had one `decliner_exposed`, which this change does not cause).
  The circle pair floor equals the utility floor. For Friend this keeps every valued pair eligible for a circle: a valued pair has both utilities at the utility floor or above, the harmonic mean of two utilities is between them (spec/pairValue.md, "The two utilities combine as an integer harmonic mean"), and Friend's penalty per point is 0, so the standing penalty is 0 (spec/pairValue.md, "Each point of gap above the free gap lowers the value"). In a lane with a penalty above 0 this does not hold.
- **Parity band and free gap.** Decision: the private standing gap, after the offset, must stay inside the band plus both uncertainties, and the gap inside the free gap costs nothing. Friend has no vertical standing, so its band is the full range. Love uses a band of 15 points on the private appearance standing, plus both uncertainties. Love uses a free gap of 10 points, not 5. With 5, each point of a small gap that is inside the rating noise lowered the pair value, and members at the edge of the rating range, where fewer partners sit near them, lost their weekly assignment to pairs in the middle. On the love block's pinned seeds (13 to 16, 4 weeks, 300 per city, with the exposure floor in the weekly assignment), the lowest rating quintile's dates against the overall rate went from 0.839 to 0.928 (gate 0.85 or more). Dates per member-month against random went from 0.822 to 0.834, and second dates per seed against random went from 1.811 to 1.541. On seeds 1 to 8, the same change moved the lowest quintile from 0.853 to 0.960 and kept second dates per member-month at 0.041. The penalty per point past the free gap stays 10, so each point of a large gap still costs the same; only the first 10 points are free. Cofounder and Intro use track record and allow a wider band than Invest. Hire's band follows from its 25-point role levels (below). Only peon.biz offers Hire (`laneOffered`), and the profile builder (`packages/engine/src/match/profile.ts`) drops every membership in a lane that the pack's app does not offer. So a network-pack profile with an explicit `lane:Hire` tag never becomes a Hire profile, and the Hire row applies only to career role levels. If another app offers Hire later, measure its band again, because its standings do not come from role levels. The reply and acceptance rate by standing gap tunes it, and the parity gate counter (pairs past the band) must stay 0.
- **Hire level gap: a posting's level is exact.** Decision (2026-11-17): a seat's role level is a staff-reviewed property of the posting, so it has the floor uncertainty of 3 (spec/memberStanding.md, "A standing that staff reviewed as a property of the offer has the floor uncertainty"), not the 18 of one reviewed fact. One role level is 25 standing points. Before, 15 + 18 + 18 = 51 admitted two levels. Measured with `sim --only career` (pinned seeds 13 to 16, 8 weeks), the band and every other number unchanged, before and after: proposed pairs with a backed candidate level and a gap above one level 142 of 4,767 to 0 of 4,624; hires 179 to 179 (1.03x to 1.03x keyword, 0.90x to 0.90x oracle); interviews 714 to 698 (per hire against keyword 0.75x to 0.73x, gate 0.75x or less); intros 7,056 to 6,775; openings filled 20.7% to 20.7%; 90-day retention +1.7 to +1.7 points; under-applied hires 1.04x to 1.04x; impact ratio 0.94 to 0.95; safety gates 0 to 0. The trade: candidate-weeks with at least one eligible Hire pair went from 10,964 to 10,589 and seat-weeks from 1,853 to 1,808, because those weeks had only two-level pairs.
- **Hire band 22: one level for every candidate.** Decision (2026-11-18): with the posting at the floor and band 15, the limit is 15 + 3 + the candidate's uncertainty, so a candidate with seven or more reviewed facts (uncertainty 6 or less) lost every role one level up or down (15 + 3 + 6 = 24, below 25): more evidence gave fewer roles, and the one-level step that a hiring team accepts was gone. Band 22 gives a limit from 22 + 3 + 3 = 28 to 22 + 3 + 20 = 45, so a one-level gap (25) passes for every candidate and a two-level gap (50) passes for none. Every band from 19 (19 + 3 + 3 = 25) to 26 (26 + 3 + 20 = 49) has both properties; 22 sits in the middle, 3 points above one level at the floor and 5 points below two levels for an unbacked candidate. Only 15 and 22 were measured. Measured with `sim --only career`, band 15 against band 22: role-level gap 0 of 4,624 to 0 of 4,625; hires 179 to 179; interviews 698 to 698 (0.73x to 0.73x); intros 6,775 to 6,776; openings filled 20.7% to 20.7%; impact ratio 0.95 to 0.95; matchable candidate-weeks 10,589 to 10,591, seat-weeks 1,808 to 1,808; every other gate unchanged. The simulated families have six skills, so almost no simulated candidate reaches seven reviewed facts; the engine case `packages/engine/test/career-standing.integration.test.ts` holds the candidate at seven and at ten reviewed facts. Against the base engine (band 15, posting uncertainty 18; `sim --only career`, same seeds), both options remove only two-level pairs and cost the same: hires 179 to 179 and every gate unchanged, but matchable candidate-weeks 10,964 to 10,591 (373 fewer), matchable seat-weeks 1,853 to 1,808 (45 fewer), candidate-weeks with a proposal 4,896 to 4,748, seat-weeks with a proposal 1,787 to 1,752, and intros 7,056 to 6,776. The step is not free: it removes pairs that a hiring team could see before. Band 22 is the shipped decision; band 15 with the posting at the floor (option A) is the alternative, and it is worse only for candidates with seven or more reviewed facts. With band 22 the prover ran out of resources on `lawLanePairValueSymmetric` (band 15 proved). The proof file `spec/matchLane.proof.dfy` proves the law in steps: the pair value of spec/pairValue.md is symmetric when the offset changes sign, and the lane offsets of two compatible sides are opposite.
- **Penalty per point.** Decision: each point of gap past the free gap lowers the pair value by this much. Hire and Invest use the largest penalty, because a level mismatch costs both sides most there. The acceptance rate by gap inside the band tunes it.
- **Balance, exchange floor and tolerance.** Decision: Cofounder and Intro require a balanced exchange. Each side must receive at least 200 and the two values may differ by at most 50 percent of the larger. Mentor has no balance rule, because the Offering side consents to the asymmetry. Hire and Invest use the parity band and offset as their two-way check. The share of accepted introductions that one side reports as one-sided tunes it.
- **Offset.** Decision: a mentor sits 25 standing points above a mentee. Every other lane has offset 0: an employer seat meets a candidate of its level, and a fund meets founders of its traction tier. The mentee acceptance rate by gap tunes it.
- **Weekly capacity.** Decision: the most proposals per member per week in this lane. Love, Cofounder, Mentor and Invest are scarce and get 2. The decline and no-reply rate as capacity changes tunes it.
- **Search limit and budget.** Decision: a search keeps the best `searchLimit` candidates and checks at most `searchBudget` pairs per member. The total cost is at most members times budget. The share of searches that close exact and the largest unseen bound of budgeted searches tune them.
- **Circle bounds and pair floor.** Decision: Friend and Intro form circles of 3 to 6. Every pair in a circle must reach the pair floor. A maximum of 0 means that the lane forms no circles. Mentor forms no circles: two mentees are both Seeking, so their pair has no value, and a circle needs a value for every pair. A circle around one Offering member needs its own rule, which is a later decision. The planted-partition recovery and the attendance against random groups in the `matching` block tune them.

```quint
type LaneLimits = {
  rules: PairRules, standingOffset: int,
  weeklyCapacity: int, searchLimit: int, searchBudget: int,
  circleMinimum: int, circleMaximum: int, circlePairFloor: int
}

pure val standingCeiling: int = 100
pure val standingUncertaintyCeiling: int = 20

pure def laneLimits(lane: MatchLane): LaneLimits =
  match lane {
    | Friend => {
        rules: { utilityFloor: 150, parityBand: 100, parityFreeGap: 100, parityPenaltyPerPoint: 0,
                 balanceRequired: false, exchangeFloor: 0, balanceTolerancePercent: 100 },
        standingOffset: 0, weeklyCapacity: 3, searchLimit: 12, searchBudget: 600,
        circleMinimum: 3, circleMaximum: 6, circlePairFloor: 150
      }
    | Love => {
        rules: { utilityFloor: 350, parityBand: 15, parityFreeGap: 10, parityPenaltyPerPoint: 10,
                 balanceRequired: false, exchangeFloor: 0, balanceTolerancePercent: 100 },
        standingOffset: 0, weeklyCapacity: 2, searchLimit: 10, searchBudget: 600,
        circleMinimum: 0, circleMaximum: 0, circlePairFloor: 0
      }
    | Cofounder => {
        rules: { utilityFloor: 400, parityBand: 20, parityFreeGap: 8, parityPenaltyPerPoint: 10,
                 balanceRequired: true, exchangeFloor: 200, balanceTolerancePercent: 50 },
        standingOffset: 0, weeklyCapacity: 2, searchLimit: 10, searchBudget: 600,
        circleMinimum: 0, circleMaximum: 0, circlePairFloor: 0
      }
    | Intro => {
        rules: { utilityFloor: 350, parityBand: 20, parityFreeGap: 8, parityPenaltyPerPoint: 10,
                 balanceRequired: true, exchangeFloor: 200, balanceTolerancePercent: 50 },
        standingOffset: 0, weeklyCapacity: 3, searchLimit: 12, searchBudget: 600,
        circleMinimum: 3, circleMaximum: 6, circlePairFloor: 400
      }
    | Hire => {
        rules: { utilityFloor: 400, parityBand: 22, parityFreeGap: 5, parityPenaltyPerPoint: 15,
                 balanceRequired: false, exchangeFloor: 0, balanceTolerancePercent: 100 },
        standingOffset: 0, weeklyCapacity: 3, searchLimit: 10, searchBudget: 600,
        circleMinimum: 0, circleMaximum: 0, circlePairFloor: 0
      }
    | Gig => {
        rules: { utilityFloor: 300, parityBand: 45, parityFreeGap: 20, parityPenaltyPerPoint: 4,
                 balanceRequired: false, exchangeFloor: 0, balanceTolerancePercent: 100 },
        standingOffset: 0, weeklyCapacity: 5, searchLimit: 10, searchBudget: 600,
        circleMinimum: 0, circleMaximum: 0, circlePairFloor: 0
      }
    | Mentor => {
        rules: { utilityFloor: 350, parityBand: 15, parityFreeGap: 5, parityPenaltyPerPoint: 10,
                 balanceRequired: false, exchangeFloor: 0, balanceTolerancePercent: 100 },
        standingOffset: 25, weeklyCapacity: 2, searchLimit: 8, searchBudget: 400,
        circleMinimum: 0, circleMaximum: 0, circlePairFloor: 0
      }
    | Invest => {
        rules: { utilityFloor: 400, parityBand: 15, parityFreeGap: 5, parityPenaltyPerPoint: 15,
                 balanceRequired: false, exchangeFloor: 0, balanceTolerancePercent: 100 },
        standingOffset: 0, weeklyCapacity: 2, searchLimit: 8, searchBudget: 400,
        circleMinimum: 0, circleMaximum: 0, circlePairFloor: 0
      }
    | Exchange => {
        rules: { utilityFloor: 250, parityBand: 100, parityFreeGap: 100, parityPenaltyPerPoint: 0,
                 balanceRequired: false, exchangeFloor: 0, balanceTolerancePercent: 100 },
        standingOffset: 0, weeklyCapacity: 5, searchLimit: 12, searchBudget: 600,
        circleMinimum: 0, circleMaximum: 0, circlePairFloor: 0
      }
  }

pure def lawLaneLimitsWellFormed(lane: MatchLane): bool =
  val limits = laneLimits(lane)
  val rules = limits.rules
  and {
    0 <= rules.utilityFloor, rules.utilityFloor <= pairValueScale,
    0 <= rules.exchangeFloor, rules.exchangeFloor <= pairValueScale,
    rules.balanceRequired implies rules.exchangeFloor > 0,
    0 <= rules.balanceTolerancePercent, rules.balanceTolerancePercent <= 100,
    0 <= rules.parityFreeGap, rules.parityFreeGap <= rules.parityBand, rules.parityBand <= standingCeiling,
    0 <= rules.parityPenaltyPerPoint,
    0 <= limits.standingOffset, limits.standingOffset <= standingCeiling,
    limits.weeklyCapacity > 0, limits.searchLimit > 0, limits.searchBudget > 0,
    limits.searchLimit <= limits.searchBudget,
    (limits.circleMinimum == 0 and limits.circleMaximum == 0 and limits.circlePairFloor == 0) or
      (3 <= limits.circleMinimum and limits.circleMinimum <= limits.circleMaximum and limits.circleMaximum <= 6 and
        0 < limits.circlePairFloor and limits.circlePairFloor <= pairValueScale),
  }
```

### Each lane weighs the four utility terms

The directed utility of one member for another has four terms: complement (what the other member offers of what this member seeks), affinity (shared interests), closeness (trait distance) and pack (one value that the app pack supplies). The shell computes each term from 0 to `pairValueScale` and passes the four terms with the lane's weights to `directedUtility`. Each weight is a decision:

| Lane | complement | affinity | closeness | pack |
|---|---|---|---|---|
| Friend | 1 | 6 | 2 | 1 |
| Love | 3 | 2 | 2 | 3 |
| Cofounder | 5 | 2 | 2 | 1 |
| Intro | 6 | 2 | 1 | 1 |
| Hire | 6 | 1 | 2 | 1 |
| Gig | 6 | 1 | 1 | 2 |
| Mentor | 5 | 3 | 1 | 1 |
| Invest | 6 | 2 | 1 | 1 |
| Exchange | 6 | 2 | 1 | 1 |

- **Friend** weights affinity most, because a member who looks for a friend often states no seeks, so complement is often empty. A shared interest raises a friend pair's value, but it is not required: closeness alone can reach the Friend utility floor (the decision "Friend floors" above).
- **Love** weights complement and the pack value equally, because in a date the app pack's own directed value counts as much as what one member offers of what the other seeks.
- **The work lanes** (Cofounder, Intro, Hire, Mentor, Invest) weight complement most, because a work introduction is useful only when one side has what the other seeks. Mentor gives affinity more weight than the other work lanes, because a mentee and a mentor must share a field.

The acceptance rate of approved probes by term, in the per-app worlds and the planted worlds of the `matching` block, tunes these weights. Each weight is 0 or more and the weights of a lane have a positive sum, so `directedUtility` never falls back to 0 for a lane.

```quint
type LaneWeights = { complement: int, affinity: int, closeness: int, pack: int }

pure def laneWeights(lane: MatchLane): LaneWeights =
  match lane {
    | Friend => { complement: 1, affinity: 6, closeness: 2, pack: 1 }
    | Love => { complement: 3, affinity: 2, closeness: 2, pack: 3 }
    | Cofounder => { complement: 5, affinity: 2, closeness: 2, pack: 1 }
    | Intro => { complement: 6, affinity: 2, closeness: 1, pack: 1 }
    | Hire => { complement: 6, affinity: 1, closeness: 2, pack: 1 }
    | Gig => { complement: 6, affinity: 1, closeness: 1, pack: 2 }
    | Mentor => { complement: 5, affinity: 3, closeness: 1, pack: 1 }
    | Invest => { complement: 6, affinity: 2, closeness: 1, pack: 1 }
    | Exchange => { complement: 6, affinity: 2, closeness: 1, pack: 1 }
  }

pure def lawLaneWeightsWellFormed(lane: MatchLane): bool =
  val weights = laneWeights(lane)
  and {
    0 <= weights.complement, 0 <= weights.affinity, 0 <= weights.closeness, 0 <= weights.pack,
    weights.complement + weights.affinity + weights.closeness + weights.pack > 0,
  }
```

## Story: Two sides meet across a role

> As a candidate, a mentee or a founder, I want an introduction to an employer, a mentor or an investor whose level fits mine, and I want the other side to see the same fit.

### The offering side sits above the seeking side by the lane's offset

The offset says how far a member is intended to sit above the other member. An Offering member is above by the lane's standing offset, a Seeking member is below by the same amount, and a Peer has no offset. So the offsets of two compatible sides always cancel.

```quint
pure def laneOffset(lane: MatchLane, side: LaneSide): int =
  val offset = laneLimits(lane).standingOffset
  if (side == Offering) offset else if (side == Seeking) 0 - offset else 0

pure def lawLaneOffsetAntisymmetric(lane: MatchLane, laneNearRole: LaneSide, laneFarRole: LaneSide): bool =
  laneSidesCompatible(lane, laneNearRole, laneFarRole) implies
    laneOffset(lane, laneNearRole) == 0 - laneOffset(lane, laneFarRole)
```

### A lane pair value is the same from both sides

A pair has a value only when its sides are compatible. The value is then the reciprocal pair value with the lane's offset for the first side and the lane's rules. Because the offsets cancel and the pair value is symmetric, both members of a pair get the same value, whichever member the search starts from.

```quint
pure val laneNearValues = Set(
  { utility: 1000, standing: 50, uncertainty: 0, exchange: 600 },
  { utility: 400, standing: 70, uncertainty: 20, exchange: 300 },
  { utility: 349, standing: 25, uncertainty: 5, exchange: 200 },
  { utility: 0, standing: 100, uncertainty: 0, exchange: 0 }
)
pure val laneFarValues = Set(
  { utility: 800, standing: 25, uncertainty: 3, exchange: 500 },
  { utility: 350, standing: 50, uncertainty: 0, exchange: 199 },
  { utility: 600, standing: 90, uncertainty: 20, exchange: 1000 },
  { utility: 300, standing: 55, uncertainty: 10, exchange: 250 }
)

pure def lanePairValue(lane: MatchLane, side: PairSide, sideRole: LaneSide, other: PairSide, otherRole: LaneSide): int =
  if (laneSidesCompatible(lane, sideRole, otherRole))
    pairValue(side, other, laneOffset(lane, sideRole), laneLimits(lane).rules)
  else noPairValue

pure def lawLanePairValueSymmetric(lane: MatchLane, laneNear: PairSide, laneNearRole: LaneSide, laneFar: PairSide, laneFarRole: LaneSide): bool =
  lanePairValue(lane, laneNear, laneNearRole, laneFar, laneFarRole) == lanePairValue(lane, laneFar, laneFarRole, laneNear, laneNearRole)
```

## Story: Each app offers its own lanes

> As a member of one app, I want matches only of the kinds that app is for.

### Each app offers a fixed set of lanes

The app ids are the ones in `packages/platform/src/apps.ts`. friends.help offers Friend. slop.date offers Love. peon.biz offers Hire, Gig and Cofounder. ntwrk.party offers Friend, Cofounder, Intro, Mentor, Invest and Exchange. Any other app id offers no lane. Every app offers at least one lane.

```quint
pure val appValues = Set("ntwrk", "love", "career", "friendship", "eliza")

pure def laneOffered(app: str, lane: MatchLane): bool =
  match lane {
    | Friend => app == "friendship" or app == "ntwrk"
    | Love => app == "love"
    | Cofounder => app == "career" or app == "ntwrk"
    | Intro => app == "ntwrk"
    | Hire => app == "career"
    | Gig => app == "career"
    | Mentor => app == "ntwrk"
    | Invest => app == "ntwrk"
    | Exchange => app == "ntwrk"
  }

pure def lawEveryAppHasALane(app: str): bool =
  (app == "ntwrk" or app == "love" or app == "career" or app == "friendship") implies
    (laneOffered(app, Friend) or laneOffered(app, Love) or laneOffered(app, Cofounder) or
      laneOffered(app, Intro) or laneOffered(app, Hire) or laneOffered(app, Gig) or
      laneOffered(app, Mentor) or laneOffered(app, Invest) or laneOffered(app, Exchange))
```

## Story: Friendship lanes offer teen introductions

> As a person aged 13 to 17, I want introductions only for friendship, on friends.help and in the Friend lane of The Network, so that no app matches me for dates or work.

### Only the friendship lanes of friends.help and ntwrk admit a teen introduction

A teen introduction can occur only in app `friendship` or app `ntwrk`: in the Friend lane of either app, in the categories `social` and `hobby` of `friendship`, or in the category `social` of `ntwrk`. A group plan with a teen (a table, a crew or an activity partner plan) occurs only in app `friendship`. Every caller of the [friend introduction age rule](friendIntroAge.md) computes its `friendshipLane` argument with these definitions, and no caller compares app or category strings for this decision. The pack declaration `minors: "teenFriendship"` on a pack lane is valid only where `teenFriendCategory` holds, and the run-time decision always calls these definitions. Changed (owner decision 2026-11-22): before this rule no lane admitted a person aged 13 to 17; the owner allowed friendship introductions for teens, and this rule keeps them inside friends.help. Changed (owner decision 2026-11-22, answers A2 to A5): the owner answered "friends.help and ntwrk", so the Friend lane and the `social` category of The Network also admit a teen introduction, slop.date and peon.biz still never do, and teen group plans stay on friends.help.

```quint
pure val categoryValues = Set("social", "hobby", "romance", "professional", "help", "events", "growth")

pure def teenFriendApp(app: str): bool = app == "friendship" or app == "ntwrk"

pure def teenFriendLane(app: str, lane: MatchLane): bool = teenFriendApp(app) and lane == Friend

pure def teenFriendCategory(app: str, category: str): bool =
  (app == "friendship" and (category == "social" or category == "hobby")) or (app == "ntwrk" and category == "social")

pure def teenGroupPlanApp(app: str): bool = app == "friendship"

pure def lawTeenLanesOnlyInFriendApps(app: str, lane: MatchLane, category: str): bool =
  (teenFriendLane(app, lane) or teenFriendCategory(app, category) or teenGroupPlanApp(app)) implies (app == "friendship" or app == "ntwrk")

pure def lawNoTeenOnLoveOrCareer(lane: MatchLane, category: str): bool =
  not(teenFriendLane("love", lane) or teenFriendLane("career", lane) or teenFriendCategory("love", category)
    or teenFriendCategory("career", category) or teenGroupPlanApp("love") or teenGroupPlanApp("career"))

pure def lawTeenFriendLaneSameOnBothApps(lane: MatchLane): bool = teenFriendLane("friendship", lane) == teenFriendLane("ntwrk", lane)

pure def lawNtwrkTeenCategoryIsSocial(category: str): bool = teenFriendCategory("ntwrk", category) implies category == "social"

pure def lawTeenFriendLaneIsOffered(app: str, lane: MatchLane): bool = teenFriendLane(app, lane) implies laneOffered(app, lane)

pure def lawTeenPlansOnlyOnFriendship(app: str): bool = teenGroupPlanApp(app) implies app == "friendship"
```

### A teen is never in a date, work or exchange lane

No app admits a teen introduction in the Love, Cofounder, Intro, Hire, Gig, Mentor, Invest or Exchange lane, or in the `romance` or `professional` category. Changed (owner decision 2026-11-22): the owner allowed friendship introductions for teens only, so dates, work and local exchange stay closed to every person under 18 in every app.

```quint
pure def lawNoTeenDateOrWork(app: str): bool =
  not(teenFriendLane(app, Love)) and not(teenFriendLane(app, Hire)) and not(teenFriendLane(app, Gig))
    and not(teenFriendLane(app, Cofounder)) and not(teenFriendLane(app, Invest))
    and not(teenFriendLane(app, Mentor)) and not(teenFriendLane(app, Intro))
    and not(teenFriendCategory(app, "romance")) and not(teenFriendCategory(app, "professional"))

pure def lawNoTeenExchange(app: str): bool =
  not(teenFriendLane(app, Exchange))
```

### Only a known friendship generator makes a teen item

A teen item comes only from a generator that this rule names. In app `ntwrk` these are the one-to-one introduction from a live intent (`intent_to_capability`), the Friend circle (`group_composer`) and the member request (`request`). In app `friendship` these are the friend circle, the activity partner, the member request, the weekly plan, the repeat from the Network's plan history (`friendship_repeat`) and the crew. A generator that this rule does not name is adults only, so a new generator never admits a minor without a change to this rule. The repeat generators, the event generator, the warm path, help requests, the newcomer welcome, network growth, gathering repeats, gig generators, exchange generators and the player generator are never teen generators. The Network's weekly plans and monthly gatherings on `ntwrk` are adults only. Changed (owner decision 2026-11-22, answers A2 to A5): before this rule every engine generator in `friendship` that passed the age rule could make a teen item; the owner opened the ntwrk Friend lane and small teen groups, so the build names each generator that may make a teen item, and every other generator stays adults only.

```quint
pure val generatorValues = Set("intent_to_capability", "group_composer", "request", "friend_circle", "activity_partner",
  "plan", "friendship_repeat", "crew", "same_table_again", "second_encounter", "event_anchor", "warm_path", "help_request",
  "newcomer_welcome", "network_growth", "plans_buddy", "gathering_second_encounter", "player", "nc_detection",
  "worker_to_gigs", "gig_to_workers", "exchange_match")

pure def teenGenerator(app: str, generator: str): bool =
  (app == "ntwrk" and (generator == "intent_to_capability" or generator == "group_composer" or generator == "request"))
    or (app == "friendship" and (generator == "friend_circle" or generator == "activity_partner" or generator == "request"
      or generator == "plan" or generator == "friendship_repeat" or generator == "crew"))

pure def lawTeenGeneratorOnlyInFriendApps(app: str, generator: str): bool = teenGenerator(app, generator) implies teenFriendApp(app)

pure def lawNtwrkHasNoTeenPlans(generator: str): bool =
  (generator == "plan" or generator == "friendship_repeat" or generator == "crew") implies not(teenGenerator("ntwrk", generator))

pure def lawRepeatsAndContributorsNeverTeen(app: str): bool =
  not(teenGenerator(app, "second_encounter") or teenGenerator(app, "same_table_again") or teenGenerator(app, "event_anchor")
    or teenGenerator(app, "warm_path") or teenGenerator(app, "help_request") or teenGenerator(app, "newcomer_welcome")
    or teenGenerator(app, "network_growth") or teenGenerator(app, "gathering_second_encounter") or teenGenerator(app, "player")
    or teenGenerator(app, "worker_to_gigs") or teenGenerator(app, "gig_to_workers") or teenGenerator(app, "exchange_match"))
```
