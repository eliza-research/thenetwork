# Love pack value

This library gives the Love lane's pack term: one member's directed value of a first date with another member, from `0` to `1000`. The [reciprocal pair value](pairValue.md) weighs it with the other utility terms, and the [relationship lanes](matchLane.md) spec gives the Love weights (complement 3, affinity 2, pack 3) and the Love utility floor of 350. The [candidate search](candidateSearch.md) uses the bounds of this library in place of a full pack value. The flow models are the [matching engine](models/matching_engine.md) and the [candidate pool](models/candidate_pool.md). It serves [Story F11](product/stories.md#story-f11--consider-a-one-to-one-introduction).

The love pack shell (`packages/engine/src/packs/love/score.ts`) reads each member's stated answers from the profile and supplies them as the sum types below. It also supplies four pair inputs: the number of shared interests, whether the planned activity misses the seeker's stated activities, the body-type fit, and whether the two members stated a common free slot. Three factors come from numbers that are not integer tables: the stated type against the partner's self-description, the seeker's revealed taste from post-date ratings, and the seeker's revealed body-type preference. The shell computes each as a permille factor and supplies it with the seeker's ceiling for that factor; this library clamps each factor at its ceiling. The shell keeps the hard filters (stated dealbreakers, age, orientation, distance, blocks), the appearance standing, and all storage. The value is private: it never appears in member-facing text.

Stated preferences are filters in the shell (`rules.ts`), so this value counts only compatibility signals: goals, lifestyle answers, shared interests, the planned activity, the stated type against the partner's self-description, the seeker's own revealed taste, logistics, and body type. The stated type has a small weight by design, because a stated type predicts little about who a person enjoys on a date (Eastwick and Finkel 2008). The revealed taste is a property of one pair, so no property of one member alone enters the value; the appearance rating is the member's private lane standing and is not a factor here ([member standing](memberStanding.md), "Story: Estimate standing from facts, never from popularity"). An unknown answer gives an expected factor, never zero and never a guess shown as a fact. The value reads no race or ethnicity (the profile has no such field) and no hidden simulator truth. The pack option `learned.enabled` turns the revealed-taste factor off (the factor is then 1000), and the body-type options `enabled`, `minConfidence` and `revealedShrink` select which partners have a confident rated body type and how much the revealed body-type preference shrinks toward 0. These options are not second paths of this library: they choose which input the shell supplies (a measured factor or the neutral 1000), and every table and the clamp stay the same. Production uses the defaults (both on); the simulator turns them off only in its ablation arms (`packages/sim/src/apps/love/packEval.ts`).

This spec replaces the floating-point pack value of the love pack (`compatEstimate`, `directional`, `logistics` and `bodyTypeFactor`) and its option tables (`compat`, `logistics`, `learned.taste`, `statedWeight`, `revealedWeight`). It does so because the candidate search needs a proved upper bound on the pack term, and a bound is provable only on integer arithmetic. The tables are now fixed in this spec. The love pack evaluation presets `x typeWeight 0.3` and `- no compat model` set the removed options and are removed with them. Decision (2026-11-22): do not restore them as options, because an option that changes a proved table is a second path; a new ablation is a change to this spec.

## Story: Value a first date from stated answers

> As a member of slop.date, I want the agent to propose a first date with someone whose stated answers fit mine, and I want an unknown answer to count as a small doubt, never as a fact.

### Each stated answer gives a factor from a fixed table

A factor is in permille: `1000` is no change. A goal clash (casual against long-term) gives 600. A goal that differs in another way, or a goal that either member did not state, gives 850. A clash between two stated answers gives 800 for smoking (never against regular), 850 for drinking (never against regular), 850 for a religion importance gap of 2 or more, and 750 for politics (left against right). A wants-kids clash (yes against no) gives 700, and counts only when the seeker's goal is not casual. Each answer that either member did not state gives one unknown answer, and the unknown answers together give a factor of `0.97` to their number, in permille: 1000, 970, 941, 913, 885 and 859 for 0 to 5 unknown answers. A negative religion importance means not stated. Each entry is the float of the replaced model rounded to permille (0.6, 0.85, 0.8, 0.85, 0.85, 0.75, 0.7 and 0.97), so that the integer value moves as little as possible from the measured model.

```quint
pure val lovePackScale: int = 1000

type LoveGoal = LoveGoalCasual | LoveGoalLongTerm | LoveGoalUnsure | LoveGoalUnstated
type LoveHabit = LoveHabitNever | LoveHabitOccasional | LoveHabitRegular | LoveHabitUnstated
type LoveKids = LoveKidsYes | LoveKidsNo | LoveKidsOpen | LoveKidsUnstated
type LovePolitics = LovePoliticsLeft | LovePoliticsRight | LovePoliticsMiddle | LovePoliticsUnstated

type LovePackAnswers = {
  goal: LoveGoal, smoking: LoveHabit, drinking: LoveHabit, religionImportance: int,
  politics: LovePolitics, hasKids: LoveKids, wantsKids: LoveKids
}

pure def loveGoalFactor(own: LoveGoal, other: LoveGoal): int =
  if (own == LoveGoalUnstated or other == LoveGoalUnstated) 850
  else if ((own == LoveGoalCasual and other == LoveGoalLongTerm) or (own == LoveGoalLongTerm and other == LoveGoalCasual)) 600
  else if (own != other) 850
  else 1000

pure def loveHabitClash(own: LoveHabit, other: LoveHabit, clash: int): int =
  if ((own == LoveHabitNever and other == LoveHabitRegular) or (own == LoveHabitRegular and other == LoveHabitNever)) clash
  else 1000

pure def loveReligionClash(own: int, other: int): int =
  val gap = if (own > other) own - other else other - own
  if (own >= 0 and other >= 0 and gap >= 2) 850 else 1000

pure def lovePoliticsClash(own: LovePolitics, other: LovePolitics): int =
  if ((own == LovePoliticsLeft and other == LovePoliticsRight) or (own == LovePoliticsRight and other == LovePoliticsLeft)) 750
  else 1000

pure def loveKidsCounted(ownAnswers: LovePackAnswers): bool = ownAnswers.goal != LoveGoalCasual

pure def loveKidsClash(ownAnswers: LovePackAnswers, partner: LovePackAnswers): int =
  if (loveKidsCounted(ownAnswers) and
      ((ownAnswers.wantsKids == LoveKidsYes and partner.wantsKids == LoveKidsNo) or
       (ownAnswers.wantsKids == LoveKidsNo and partner.wantsKids == LoveKidsYes))) 700
  else 1000

pure def loveUnstatedCount(ownAnswers: LovePackAnswers, partner: LovePackAnswers): int =
  (if (ownAnswers.smoking == LoveHabitUnstated or partner.smoking == LoveHabitUnstated) 1 else 0) +
  (if (ownAnswers.drinking == LoveHabitUnstated or partner.drinking == LoveHabitUnstated) 1 else 0) +
  (if (ownAnswers.religionImportance < 0 or partner.religionImportance < 0) 1 else 0) +
  (if (ownAnswers.politics == LovePoliticsUnstated or partner.politics == LovePoliticsUnstated) 1 else 0) +
  (if (loveKidsCounted(ownAnswers) and (ownAnswers.wantsKids == LoveKidsUnstated or partner.wantsKids == LoveKidsUnstated)) 1 else 0)

pure def loveUnstatedFactor(count: int): int =
  if (count <= 0) 1000
  else if (count == 1) 970
  else if (count == 2) 941
  else if (count == 3) 913
  else if (count == 4) 885
  else 859
```

### A partner's answer that is often a dealbreaker counts when the seeker stated no dealbreakers

When the seeker stated no dealbreakers, each partner answer that people often hold as a dealbreaker lowers the value: a regular smoker for a seeker who does not smoke or did not say (720), a regular drinker for a seeker who does not drink regularly (877), a partner with kids for a seeker without kids (906), a wants-kids clash (720), an important religion for a seeker to whom religion is not important (877), no religion for a seeker to whom religion is important (720), and opposite politics (720). The factors are `0.72` to the powers 1, 0.4 and 0.3 of the measured model, in permille. The base 0.72 is `1 - 0.35 x 0.8` of the replaced model, where 0.35 was its chance that such an answer is a real dealbreaker; the powers were its weights per answer, and a table per answer replaces the float power so that the value is an integer product. A seeker who stated dealbreakers has them as hard filters in the shell, so these factors are 1000.

```quint
pure def loveHiddenSmoking(ownAnswers: LovePackAnswers, partner: LovePackAnswers): int =
  if (partner.smoking == LoveHabitRegular and (ownAnswers.smoking == LoveHabitNever or ownAnswers.smoking == LoveHabitUnstated)) 720 else 1000

pure def loveHiddenDrinking(ownAnswers: LovePackAnswers, partner: LovePackAnswers): int =
  if (partner.drinking == LoveHabitRegular and ownAnswers.drinking != LoveHabitRegular) 877 else 1000

pure def loveHiddenHasKids(ownAnswers: LovePackAnswers, partner: LovePackAnswers): int =
  if (partner.hasKids == LoveKidsYes and ownAnswers.hasKids != LoveKidsYes) 906 else 1000

pure def loveHiddenWantsKids(ownAnswers: LovePackAnswers, partner: LovePackAnswers): int =
  if ((partner.wantsKids == LoveKidsYes and ownAnswers.wantsKids == LoveKidsNo) or
      (partner.wantsKids == LoveKidsNo and ownAnswers.wantsKids == LoveKidsYes)) 720 else 1000

pure def loveHiddenReligion(ownAnswers: LovePackAnswers, partner: LovePackAnswers): int =
  if (ownAnswers.religionImportance < 0 or partner.religionImportance < 0) 1000
  else if (partner.religionImportance >= 2 and ownAnswers.religionImportance == 0) 877
  else if (partner.religionImportance == 0 and ownAnswers.religionImportance >= 2) 720
  else 1000

pure def loveHiddenPolitics(ownAnswers: LovePackAnswers, partner: LovePackAnswers): int =
  if ((partner.politics == LovePoliticsRight and ownAnswers.politics == LovePoliticsLeft) or
      (partner.politics == LovePoliticsLeft and ownAnswers.politics == LovePoliticsRight)) 720 else 1000
```

### Shared interests, the planned activity, logistics and body type give factors from fixed tables

No shared interest gives 880, one gives 950, and two or more give 1000. A planned activity that is not one of the seeker's stated activities gives 920. A common free slot gives 1000, no common slot gives 750, and a partner who stated no free slot gives 900; a seeker who stated no free slot gets 900 with every partner. When the seeker stated body-type preferences, a partner whose rated body type is one of them gives 1350, one whose rated body type is not gives 741, and a partner without a confident rating gives 1000. These entries replace the floats 0.88, 0.95, 1, 0.92, 0.75, 0.9 and `exp(0.3)` and `exp(-0.3)` of the replaced model, rounded to permille, so that the planned activity, logistics and body type keep their measured strengths.

```quint
type LoveBodyFit = LoveBodyWanted | LoveBodyNotWanted | LoveBodyUnrated
type LoveSlots = LoveSlotsShared | LoveSlotsApart | LoveSlotsUnknown

pure def loveInterestFactor(shared: int): int =
  if (shared <= 0) 880 else if (shared == 1) 950 else 1000

pure def loveActivityFactor(activityMiss: bool): int = if (activityMiss) 920 else 1000

pure def loveSlotsFactor(statesFreeSlots: bool, slots: LoveSlots): int =
  if (not(statesFreeSlots)) 900
  else if (slots == LoveSlotsShared) 1000
  else if (slots == LoveSlotsApart) 750
  else 900

pure def loveBodyFactor(statesBodyPrefs: bool, bodyFit: LoveBodyFit): int =
  if (not(statesBodyPrefs)) 1000
  else if (bodyFit == LoveBodyWanted) 1350
  else if (bodyFit == LoveBodyNotWanted) 741
  else 1000
```

### A measured factor counts only up to the seeker's ceiling

The shell supplies the stated-type factor, the revealed-taste factor and the revealed body-type factor in permille, and the seeker's ceiling for the last two. The stated-type factor is `exp(0.1 x match)` with the match between -2 and 2, so its ceiling is 1222 when the seeker stated a type and 1000 otherwise. The weight 0.1 is `DATE_TYPE_WEIGHT` in the shell: a change to the weight must change `loveTypeCeiling` too, and the bound test (`packages/engine/test/love-pack-bound.integration.test.ts`) fails when the largest shell factor is above the ceiling. The revealed-taste factor is `exp(t)` in permille, where `t` is the mean of `(rating - 0.5) x cosine` over the seeker's rated dates, divided by the number of ratings plus 1. The shell gives the taste ceiling as `exp` of the mean of `|rating - 0.5|` over the same count, rounded up, because no cosine is above 1. The revealed body-type factor is `exp(r)` in permille, where `r` is the seeker's shrunk mean rating difference for the partner's body type, and the shell gives its ceiling as the largest such factor over the body types the seeker rated, and at least 1000. Each ceiling counts between 0 and 3000. A factor counts between zero and its ceiling. The revealed body-type factor counts only when the seeker stated no body-type preference. These three factors were floating-point `exp` terms in the replaced model; they become bounded permille inputs with ceilings because an `exp` of a measured number is not an integer table, and the ceilings let the bounds below count them without the costly pair inputs.

```quint
pure val lovePackBoostMost: int = 3000
pure val loveTypeCeiling: int = 1222

pure def lovePackBoostTop(ceiling: int): int =
  if (ceiling < 0) 0 else if (ceiling > lovePackBoostMost) lovePackBoostMost else ceiling

pure def lovePackBoost(factor: int, ceiling: int): int =
  val top = lovePackBoostTop(ceiling)
  if (factor < 0) 0 else if (factor > top) top else factor

type LovePackSeeker = {
  answers: LovePackAnswers, statesDealbreakers: bool, statesType: bool, statesBodyPrefs: bool,
  statesFreeSlots: bool, tasteCeiling: int, bodyLearnedCeiling: int
}

pure def loveTypeTop(seeker: LovePackSeeker): int = if (seeker.statesType) loveTypeCeiling else lovePackScale

pure def loveBodyLearnedTop(seeker: LovePackSeeker): int =
  if (seeker.statesBodyPrefs) lovePackScale else lovePackBoostTop(seeker.bodyLearnedCeiling)

pure def loveBodyLearnedFactor(seeker: LovePackSeeker, bodyLearned: int): int =
  if (seeker.statesBodyPrefs) lovePackScale else lovePackBoost(bodyLearned, seeker.bodyLearnedCeiling)
```

### The factors multiply in a fixed order with a fixed rounding rule

The product starts at one million and multiplies by each factor in turn, dividing by 1000 with truncation after each step, so three extra digits are kept. A negative factor counts as zero. The directional part (answers, dealbreakers, interests, activity, type and taste) is limited to one million, then logistics and the two body-type factors multiply. The result is rounded half up to permille and limited to `0` to `1000`. The product never falls when any factor rises. The replaced model multiplied floats and rounded once; the truncation after each step gives a different value for about 17% of pairs, by at most 2 permille, and the integer order makes the value and its bounds exact and provable. Measured on 200,000 seeded pairs: 82.8% of values are equal to the replaced model, and the difference has median 0, 99th percentile 1 and maximum 2.

```quint
pure val lovePackMicro: int = 1000000

type LovePackFactors = {
  goal: int, smoking: int, drinking: int, religion: int, politics: int, kids: int, unstated: int,
  hiddenSmoking: int, hiddenDrinking: int, hiddenHasKids: int, hiddenWantsKids: int, hiddenReligion: int, hiddenPolitics: int,
  interests: int, activity: int, typeFit: int, taste: int, slots: int, body: int, bodyLearned: int
}

pure def lovePackTimes(running: int, factor: int): int =
  val counted = if (factor > 0) factor else 0
  (running * counted) / lovePackScale

pure def lovePackProduct(factors: LovePackFactors): int =
  val p1 = lovePackTimes(lovePackMicro, factors.goal)
  val p2 = lovePackTimes(p1, factors.smoking)
  val p3 = lovePackTimes(p2, factors.drinking)
  val p4 = lovePackTimes(p3, factors.religion)
  val p5 = lovePackTimes(p4, factors.politics)
  val p6 = lovePackTimes(p5, factors.kids)
  val p7 = lovePackTimes(p6, factors.unstated)
  val p8 = lovePackTimes(p7, factors.hiddenSmoking)
  val p9 = lovePackTimes(p8, factors.hiddenDrinking)
  val p10 = lovePackTimes(p9, factors.hiddenHasKids)
  val p11 = lovePackTimes(p10, factors.hiddenWantsKids)
  val p12 = lovePackTimes(p11, factors.hiddenReligion)
  val p13 = lovePackTimes(p12, factors.hiddenPolitics)
  val p14 = lovePackTimes(p13, factors.interests)
  val p15 = lovePackTimes(p14, factors.activity)
  val p16 = lovePackTimes(p15, factors.typeFit)
  val p17 = lovePackTimes(p16, factors.taste)
  val directional = if (p17 > lovePackMicro) lovePackMicro else p17
  val q1 = lovePackTimes(directional, factors.slots)
  val q2 = lovePackTimes(q1, factors.body)
  val q3 = lovePackTimes(q2, factors.bodyLearned)
  val rounded = (q3 + lovePackScale / 2) / lovePackScale
  if (rounded > lovePackScale) lovePackScale else rounded

pure val lowerValues = Set(
  { goal: 600, smoking: 800, drinking: 850, religion: 850, politics: 750, kids: 700, unstated: 859,
    hiddenSmoking: 720, hiddenDrinking: 877, hiddenHasKids: 906, hiddenWantsKids: 720, hiddenReligion: 720, hiddenPolitics: 720,
    interests: 880, activity: 920, typeFit: 819, taste: 700, slots: 750, body: 741, bodyLearned: 400 },
  { goal: 1000, smoking: 1000, drinking: 1000, religion: 1000, politics: 1000, kids: 1000, unstated: 1000,
    hiddenSmoking: 1000, hiddenDrinking: 1000, hiddenHasKids: 1000, hiddenWantsKids: 1000, hiddenReligion: 1000, hiddenPolitics: 1000,
    interests: 1000, activity: 1000, typeFit: 1222, taste: 1649, slots: 1000, body: 1350, bodyLearned: 2718 },
  { goal: -5, smoking: 0, drinking: 1000, religion: 1, politics: 999, kids: 1000, unstated: 970,
    hiddenSmoking: 1000, hiddenDrinking: 1000, hiddenHasKids: 1000, hiddenWantsKids: 1000, hiddenReligion: 1000, hiddenPolitics: 1000,
    interests: 950, activity: 1000, typeFit: 1000, taste: 1000, slots: 900, body: 1000, bodyLearned: 1000 },
)
pure val upperValues = lowerValues

pure def lovePackFactorsAtMost(lower: LovePackFactors, upper: LovePackFactors): bool =
  and {
    lower.goal <= upper.goal, lower.smoking <= upper.smoking, lower.drinking <= upper.drinking,
    lower.religion <= upper.religion, lower.politics <= upper.politics, lower.kids <= upper.kids,
    lower.unstated <= upper.unstated, lower.hiddenSmoking <= upper.hiddenSmoking,
    lower.hiddenDrinking <= upper.hiddenDrinking, lower.hiddenHasKids <= upper.hiddenHasKids,
    lower.hiddenWantsKids <= upper.hiddenWantsKids, lower.hiddenReligion <= upper.hiddenReligion,
    lower.hiddenPolitics <= upper.hiddenPolitics, lower.interests <= upper.interests,
    lower.activity <= upper.activity, lower.typeFit <= upper.typeFit, lower.taste <= upper.taste,
    lower.slots <= upper.slots, lower.body <= upper.body, lower.bodyLearned <= upper.bodyLearned,
  }

pure def lawLovePackProductBounded(lower: LovePackFactors): bool =
  val product = lovePackProduct(lower)
  0 <= product and product <= lovePackScale

pure def lawLovePackProductMonotone(lower: LovePackFactors, upper: LovePackFactors): bool =
  lovePackFactorsAtMost(lower, upper) implies lovePackProduct(lower) <= lovePackProduct(upper)
```

### The directed pack value is the product of the factors of one pair

The shell supplies, for one seeker and one partner, the cheap pair inputs (shared interests, the stated-type factor, the body-type fit and the free slots) and the costly ones (whether the planned activity misses, the revealed-taste factor and the revealed body-type factor). The value is new as integer arithmetic: it replaces the float product of the love pack so that the Love lane's pack term has one proved definition that the bounds below can be compared with. The shell reads a member's answers once per profile and the seeker's ceilings once per profile and options, because the engine builds new profiles for each engine input.

```quint
type LovePackCheap = { sharedInterests: int, typeFit: int, bodyFit: LoveBodyFit, slots: LoveSlots }
type LovePackPair = { cheap: LovePackCheap, activityMiss: bool, taste: int, bodyLearned: int }

pure def lovePackAnswerFactors(seeker: LovePackSeeker, partner: LovePackAnswers, cheap: LovePackCheap): LovePackFactors =
  val own = seeker.answers
  val hidden = not(seeker.statesDealbreakers)
  {
    goal: loveGoalFactor(own.goal, partner.goal),
    smoking: loveHabitClash(own.smoking, partner.smoking, 800),
    drinking: loveHabitClash(own.drinking, partner.drinking, 850),
    religion: loveReligionClash(own.religionImportance, partner.religionImportance),
    politics: lovePoliticsClash(own.politics, partner.politics),
    kids: loveKidsClash(own, partner),
    unstated: loveUnstatedFactor(loveUnstatedCount(own, partner)),
    hiddenSmoking: if (hidden) loveHiddenSmoking(own, partner) else 1000,
    hiddenDrinking: if (hidden) loveHiddenDrinking(own, partner) else 1000,
    hiddenHasKids: if (hidden) loveHiddenHasKids(own, partner) else 1000,
    hiddenWantsKids: if (hidden) loveHiddenWantsKids(own, partner) else 1000,
    hiddenReligion: if (hidden) loveHiddenReligion(own, partner) else 1000,
    hiddenPolitics: if (hidden) loveHiddenPolitics(own, partner) else 1000,
    interests: loveInterestFactor(cheap.sharedInterests),
    activity: 1000,
    typeFit: lovePackBoost(cheap.typeFit, loveTypeTop(seeker)),
    taste: lovePackBoostTop(seeker.tasteCeiling),
    slots: loveSlotsFactor(seeker.statesFreeSlots, cheap.slots),
    body: loveBodyFactor(seeker.statesBodyPrefs, cheap.bodyFit),
    bodyLearned: loveBodyLearnedTop(seeker),
  }

pure def lovePackPairFactors(seeker: LovePackSeeker, partner: LovePackAnswers, pair: LovePackPair): LovePackFactors =
  val cheapFactors = lovePackAnswerFactors(seeker, partner, pair.cheap)
  { ...cheapFactors,
    activity: loveActivityFactor(pair.activityMiss),
    taste: lovePackBoost(pair.taste, seeker.tasteCeiling),
    bodyLearned: loveBodyLearnedFactor(seeker, pair.bodyLearned) }

pure def lovePackValue(seeker: LovePackSeeker, partner: LovePackAnswers, pair: LovePackPair): int =
  lovePackProduct(lovePackPairFactors(seeker, partner, pair))

pure val partnerValues = Set(
  { goal: LoveGoalCasual, smoking: LoveHabitRegular, drinking: LoveHabitNever, religionImportance: 0, politics: LovePoliticsLeft, hasKids: LoveKidsYes, wantsKids: LoveKidsNo },
  { goal: LoveGoalLongTerm, smoking: LoveHabitNever, drinking: LoveHabitRegular, religionImportance: 3, politics: LovePoliticsRight, hasKids: LoveKidsNo, wantsKids: LoveKidsYes },
  { goal: LoveGoalUnstated, smoking: LoveHabitUnstated, drinking: LoveHabitUnstated, religionImportance: -1, politics: LovePoliticsUnstated, hasKids: LoveKidsUnstated, wantsKids: LoveKidsUnstated },
  { goal: LoveGoalUnsure, smoking: LoveHabitOccasional, drinking: LoveHabitUnstated, religionImportance: 2, politics: LovePoliticsMiddle, hasKids: LoveKidsNo, wantsKids: LoveKidsOpen },
)
pure val seekerValues = Set(
  { answers: { goal: LoveGoalLongTerm, smoking: LoveHabitNever, drinking: LoveHabitRegular, religionImportance: 3, politics: LovePoliticsRight, hasKids: LoveKidsNo, wantsKids: LoveKidsYes }, statesDealbreakers: false, statesType: true, statesBodyPrefs: false,
    statesFreeSlots: true, tasteCeiling: 1649, bodyLearnedCeiling: 2718 },
  { answers: { goal: LoveGoalCasual, smoking: LoveHabitRegular, drinking: LoveHabitNever, religionImportance: 0, politics: LovePoliticsLeft, hasKids: LoveKidsYes, wantsKids: LoveKidsNo }, statesDealbreakers: true, statesType: false, statesBodyPrefs: true,
    statesFreeSlots: false, tasteCeiling: 1000, bodyLearnedCeiling: 1000 },
  { answers: { goal: LoveGoalUnstated, smoking: LoveHabitUnstated, drinking: LoveHabitUnstated, religionImportance: -1, politics: LovePoliticsUnstated, hasKids: LoveKidsUnstated, wantsKids: LoveKidsUnstated }, statesDealbreakers: false, statesType: true, statesBodyPrefs: false,
    statesFreeSlots: true, tasteCeiling: -3, bodyLearnedCeiling: 9000 },
  { answers: { goal: LoveGoalUnsure, smoking: LoveHabitOccasional, drinking: LoveHabitUnstated, religionImportance: 2, politics: LovePoliticsMiddle, hasKids: LoveKidsNo, wantsKids: LoveKidsOpen }, statesDealbreakers: false, statesType: false, statesBodyPrefs: true,
    statesFreeSlots: true, tasteCeiling: 1200, bodyLearnedCeiling: 0 },
)
pure val pairValues = Set(
  { cheap: { sharedInterests: 0, typeFit: 1221, bodyFit: LoveBodyWanted, slots: LoveSlotsShared },
    activityMiss: false, taste: 1649, bodyLearned: 2718 },
  { cheap: { sharedInterests: 1, typeFit: 819, bodyFit: LoveBodyNotWanted, slots: LoveSlotsApart },
    activityMiss: true, taste: 700, bodyLearned: 500 },
  { cheap: { sharedInterests: 3, typeFit: 5000, bodyFit: LoveBodyUnrated, slots: LoveSlotsUnknown },
    activityMiss: false, taste: 9000, bodyLearned: -2 },
  { cheap: { sharedInterests: -1, typeFit: -40, bodyFit: LoveBodyWanted, slots: LoveSlotsApart },
    activityMiss: true, taste: 1000, bodyLearned: 1000 },
)

pure def lawLovePackValueBounded(seeker: LovePackSeeker, partner: LovePackAnswers, pair: LovePackPair): bool =
  val packValue = lovePackValue(seeker, partner, pair)
  0 <= packValue and packValue <= lovePackScale
```

## Story: Skip partners whose pack value cannot reach the floor

> As the matching engine, I want a cheap upper bound on the pack value of a partner, and of a whole class of partners, so that a search can pass over partners who cannot reach the Love floor without computing their full value.

### The pair bound needs only the cheap pair inputs and is at least the pack value

The pair bound uses every answer factor and the cheap pair inputs exactly. It counts the planned activity as a hit and the revealed taste and revealed body-type factors at the seeker's ceilings. This bound is new: before it, the candidate search counted the pack term of every touched candidate at 1000, so a Love partner with no shared tag had a utility bound of `3 x 1000 / 8 = 375`, above the Love floor of 350. With the Love weights (complement 3, affinity 2, pack 3, no closeness for love), a partner with no shared tag misses the floor when its pack bound is 933 or less. The [candidate search](candidateSearch.md) now uses this bound for each touched Love candidate through the pack-bound hook next to `packValue`, which the love pack fills with `lovePackBound`. This changed because the search did not call the bound before, so no Love search got faster.

```quint
pure def lovePackPairBound(seeker: LovePackSeeker, partner: LovePackAnswers, cheap: LovePackCheap): int =
  lovePackProduct(lovePackAnswerFactors(seeker, partner, cheap))

pure def lawLovePackPairBound(seeker: LovePackSeeker, partner: LovePackAnswers, pair: LovePackPair): bool =
  lovePackValue(seeker, partner, pair) <= lovePackPairBound(seeker, partner, pair.cheap)
```

### A partner class has a cap that is at least the pair bound of every partner in it

A partner's class is the partner's goal and the number of the partner's unstated answers among smoking, drinking, religion importance and politics, counted up to 3. That gives 16 classes. The class cap counts the goal factor exactly. It counts the unknown-answer factor for the larger of the seeker's own unstated answers and the class count, because an answer that either member did not state is unknown. It counts every other answer factor at 1000, the planned activity as a hit, logistics, the type and the body-type factors at the seeker's ceilings. An untouched partner shares no interest and no free slot with the seeker (the candidate search knows this for a partner that it found in no posting), so the cap for untouched partners counts no shared interest (880) and no common slot (900). The cap is new: it lets the search bound every partner that it did not touch by the largest cap over the classes in the window, in place of 1000. The untouched cap is sound for a partner only when the search walked every interest posting and every `free:<slot>` posting of the seeker without touching that partner. The love pack puts each free slot in both the offers and the seeks of a member, so a common free slot is a complement hit. While a posting of either kind is still open, the search must use the cap with `untouched` false. The class key in the shell is `4 x goal + unstated` with the goals in the order casual, long-term, unsure, unstated, which gives the keys 0 to 15. The cap bounds only the seeker's own direction; the partner's direction is the partner's cap with the seeker's class. The [candidate search](candidateSearch.md) now uses the largest cap over the classes in the window for the seeker's direction of its untouched bound, and passes `untouched` true only when every tag range of its walk is fully walked, which includes every interest posting and every `free:<slot>` posting; the partner's direction still counts at 1000. This changed because the search did not call the cap before, so a Love search walked its whole window whenever its tag ranges did not close it.

```quint
type LovePackClass = { goal: LoveGoal, unstated: int }

pure val lovePackClassUnstatedMost: int = 3

pure def lovePackPartnerUnstated(partner: LovePackAnswers): int =
  (if (partner.smoking == LoveHabitUnstated) 1 else 0) +
  (if (partner.drinking == LoveHabitUnstated) 1 else 0) +
  (if (partner.religionImportance < 0) 1 else 0) +
  (if (partner.politics == LovePoliticsUnstated) 1 else 0)

pure def lovePackClassOf(partner: LovePackAnswers): LovePackClass =
  val unstated = lovePackPartnerUnstated(partner)
  { goal: partner.goal, unstated: if (unstated > lovePackClassUnstatedMost) lovePackClassUnstatedMost else unstated }

pure def loveSeekerUnstated(ownAnswers: LovePackAnswers): int =
  (if (ownAnswers.smoking == LoveHabitUnstated) 1 else 0) +
  (if (ownAnswers.drinking == LoveHabitUnstated) 1 else 0) +
  (if (ownAnswers.religionImportance < 0) 1 else 0) +
  (if (ownAnswers.politics == LovePoliticsUnstated) 1 else 0) +
  (if (loveKidsCounted(ownAnswers) and ownAnswers.wantsKids == LoveKidsUnstated) 1 else 0)

pure def lovePackClassCap(seeker: LovePackSeeker, partnerClass: LovePackClass, untouched: bool): int =
  val ownUnstated = loveSeekerUnstated(seeker.answers)
  val unstated = if (ownUnstated > partnerClass.unstated) ownUnstated else partnerClass.unstated
  lovePackProduct({
    goal: loveGoalFactor(seeker.answers.goal, partnerClass.goal),
    smoking: 1000, drinking: 1000, religion: 1000, politics: 1000, kids: 1000,
    unstated: loveUnstatedFactor(unstated),
    hiddenSmoking: 1000, hiddenDrinking: 1000, hiddenHasKids: 1000, hiddenWantsKids: 1000,
    hiddenReligion: 1000, hiddenPolitics: 1000,
    interests: if (untouched) loveInterestFactor(0) else 1000,
    activity: 1000,
    typeFit: loveTypeTop(seeker),
    taste: lovePackBoostTop(seeker.tasteCeiling),
    slots: if (untouched or not(seeker.statesFreeSlots)) 900 else 1000,
    body: if (seeker.statesBodyPrefs) 1350 else 1000,
    bodyLearned: loveBodyLearnedTop(seeker),
  })

pure def lawLovePackClassCap(seeker: LovePackSeeker, partner: LovePackAnswers, pair: LovePackPair, untouched: bool): bool =
  val cap = lovePackClassCap(seeker, lovePackClassOf(partner), untouched)
  (untouched implies (pair.cheap.sharedInterests <= 0 and pair.cheap.slots != LoveSlotsShared)) implies
    (lovePackPairBound(seeker, partner, pair.cheap) <= cap and lovePackValue(seeker, partner, pair) <= cap)
```
