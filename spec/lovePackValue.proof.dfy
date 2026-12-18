lemma LovePackDivideMonotone(smaller: int, larger: int)
  requires 0 <= smaller <= larger
  ensures 0 <= quotient_lovePackValue(smaller, lovePackScale) <= quotient_lovePackValue(larger, lovePackScale)
{
  assert quotient_lovePackValue(smaller, lovePackScale) == smaller / lovePackScale;
  assert quotient_lovePackValue(larger, lovePackScale) == larger / lovePackScale;
  var low := smaller / lovePackScale;
  var high := larger / lovePackScale;
  assert smaller == low * lovePackScale + smaller % lovePackScale;
  assert larger == high * lovePackScale + larger % lovePackScale;
  assert 0 <= smaller % lovePackScale < lovePackScale;
  assert 0 <= larger % lovePackScale < lovePackScale;
  if low > high {
    assert low * lovePackScale >= (high + 1) * lovePackScale;
    assert smaller >= (high + 1) * lovePackScale;
    assert larger < (high + 1) * lovePackScale;
  }
  if low < 0 {
    assert low * lovePackScale <= -lovePackScale;
  }
}

lemma LovePackTimesMonotone(running: int, raised: int, factor: int, larger: int)
  requires 0 <= running <= raised && factor <= larger
  ensures 0 <= lovePackTimes(running, factor) <= lovePackTimes(raised, larger)
{
  var counted := if factor > 0 then factor else 0;
  var largerCounted := if larger > 0 then larger else 0;
  assert 0 <= counted <= largerCounted;
  assert 0 <= (raised - running) * counted;
  assert running * counted <= raised * counted;
  assert 0 <= raised * (largerCounted - counted);
  assert raised * counted <= raised * largerCounted;
  assert 0 <= running * counted;
  LovePackDivideMonotone(running * counted, raised * largerCounted);
  assert lovePackTimes(running, factor) == quotient_lovePackValue(running * counted, lovePackScale);
  assert lovePackTimes(raised, larger) == quotient_lovePackValue(raised * largerCounted, lovePackScale);
}

lemma lawLovePackProductMonotone_ensures(lower: LovePackFactors, upper: LovePackFactors)
  ensures (lawLovePackProductMonotone(lower, upper) == true)
{
  if lovePackFactorsAtMost(lower, upper) {
    var a1 := lovePackTimes(lovePackMicro, lower.goal);
    var b1 := lovePackTimes(lovePackMicro, upper.goal);
    LovePackTimesMonotone(lovePackMicro, lovePackMicro, lower.goal, upper.goal);
    var a2 := lovePackTimes(a1, lower.smoking);
    var b2 := lovePackTimes(b1, upper.smoking);
    LovePackTimesMonotone(a1, b1, lower.smoking, upper.smoking);
    var a3 := lovePackTimes(a2, lower.drinking);
    var b3 := lovePackTimes(b2, upper.drinking);
    LovePackTimesMonotone(a2, b2, lower.drinking, upper.drinking);
    var a4 := lovePackTimes(a3, lower.religion);
    var b4 := lovePackTimes(b3, upper.religion);
    LovePackTimesMonotone(a3, b3, lower.religion, upper.religion);
    var a5 := lovePackTimes(a4, lower.politics);
    var b5 := lovePackTimes(b4, upper.politics);
    LovePackTimesMonotone(a4, b4, lower.politics, upper.politics);
    var a6 := lovePackTimes(a5, lower.kids);
    var b6 := lovePackTimes(b5, upper.kids);
    LovePackTimesMonotone(a5, b5, lower.kids, upper.kids);
    var a7 := lovePackTimes(a6, lower.unstated);
    var b7 := lovePackTimes(b6, upper.unstated);
    LovePackTimesMonotone(a6, b6, lower.unstated, upper.unstated);
    var a8 := lovePackTimes(a7, lower.hiddenSmoking);
    var b8 := lovePackTimes(b7, upper.hiddenSmoking);
    LovePackTimesMonotone(a7, b7, lower.hiddenSmoking, upper.hiddenSmoking);
    var a9 := lovePackTimes(a8, lower.hiddenDrinking);
    var b9 := lovePackTimes(b8, upper.hiddenDrinking);
    LovePackTimesMonotone(a8, b8, lower.hiddenDrinking, upper.hiddenDrinking);
    var a10 := lovePackTimes(a9, lower.hiddenHasKids);
    var b10 := lovePackTimes(b9, upper.hiddenHasKids);
    LovePackTimesMonotone(a9, b9, lower.hiddenHasKids, upper.hiddenHasKids);
    var a11 := lovePackTimes(a10, lower.hiddenWantsKids);
    var b11 := lovePackTimes(b10, upper.hiddenWantsKids);
    LovePackTimesMonotone(a10, b10, lower.hiddenWantsKids, upper.hiddenWantsKids);
    var a12 := lovePackTimes(a11, lower.hiddenReligion);
    var b12 := lovePackTimes(b11, upper.hiddenReligion);
    LovePackTimesMonotone(a11, b11, lower.hiddenReligion, upper.hiddenReligion);
    var a13 := lovePackTimes(a12, lower.hiddenPolitics);
    var b13 := lovePackTimes(b12, upper.hiddenPolitics);
    LovePackTimesMonotone(a12, b12, lower.hiddenPolitics, upper.hiddenPolitics);
    var a14 := lovePackTimes(a13, lower.interests);
    var b14 := lovePackTimes(b13, upper.interests);
    LovePackTimesMonotone(a13, b13, lower.interests, upper.interests);
    var a15 := lovePackTimes(a14, lower.activity);
    var b15 := lovePackTimes(b14, upper.activity);
    LovePackTimesMonotone(a14, b14, lower.activity, upper.activity);
    var a16 := lovePackTimes(a15, lower.typeFit);
    var b16 := lovePackTimes(b15, upper.typeFit);
    LovePackTimesMonotone(a15, b15, lower.typeFit, upper.typeFit);
    var a17 := lovePackTimes(a16, lower.taste);
    var b17 := lovePackTimes(b16, upper.taste);
    LovePackTimesMonotone(a16, b16, lower.taste, upper.taste);
    var ad := if a17 > lovePackMicro then lovePackMicro else a17;
    var bd := if b17 > lovePackMicro then lovePackMicro else b17;
    assert 0 <= ad <= bd;
    var a18 := lovePackTimes(ad, lower.slots);
    var b18 := lovePackTimes(bd, upper.slots);
    LovePackTimesMonotone(ad, bd, lower.slots, upper.slots);
    var a19 := lovePackTimes(a18, lower.body);
    var b19 := lovePackTimes(b18, upper.body);
    LovePackTimesMonotone(a18, b18, lower.body, upper.body);
    var a20 := lovePackTimes(a19, lower.bodyLearned);
    var b20 := lovePackTimes(b19, upper.bodyLearned);
    LovePackTimesMonotone(a19, b19, lower.bodyLearned, upper.bodyLearned);
    assert quotient_lovePackValue(lovePackScale, 2) == 500;
    LovePackDivideMonotone(a20 + 500, b20 + 500);
    var ar := quotient_lovePackValue(a20 + 500, lovePackScale);
    var br := quotient_lovePackValue(b20 + 500, lovePackScale);
    assert lovePackProduct(lower) == (if ar > lovePackScale then lovePackScale else ar);
    assert lovePackProduct(upper) == (if br > lovePackScale then lovePackScale else br);
  }
}

lemma LoveUnstatedFactorFalls(fewer: int, more: int)
  requires fewer <= more
  ensures loveUnstatedFactor(more) <= loveUnstatedFactor(fewer)
{
}

lemma lawLovePackPairBound_ensures(seeker: LovePackSeeker, partner: LovePackAnswers, pair: LovePackPair)
  ensures (lawLovePackPairBound(seeker, partner, pair) == true)
{
  var valueFactors := lovePackPairFactors(seeker, partner, pair);
  var boundFactors := lovePackAnswerFactors(seeker, partner, pair.cheap);
  assert valueFactors.activity <= boundFactors.activity;
  assert valueFactors.taste <= boundFactors.taste;
  assert valueFactors.bodyLearned <= boundFactors.bodyLearned;
  assert lovePackFactorsAtMost(valueFactors, boundFactors);
  lawLovePackProductMonotone_ensures(valueFactors, boundFactors);
}

lemma lawLovePackClassCap_ensures(seeker: LovePackSeeker, partner: LovePackAnswers, pair: LovePackPair, untouched: bool)
  ensures (lawLovePackClassCap(seeker, partner, pair, untouched) == true)
{
  if !untouched || (pair.cheap.sharedInterests <= 0 && !pair.cheap.slots.LoveSlotsShared?) {
    var partnerClass := lovePackClassOf(partner);
    var ownUnstated := loveSeekerUnstated(seeker.answers);
    var unstated := if ownUnstated > partnerClass.unstated then ownUnstated else partnerClass.unstated;
    var capFactors := LovePackFactors(loveGoalFactor(seeker.answers.goal, partnerClass.goal), 1000, 1000, 1000, 1000, 1000, loveUnstatedFactor(unstated), 1000, 1000, 1000, 1000, 1000, 1000, (if untouched then loveInterestFactor(0) else 1000), 1000, loveTypeTop(seeker), lovePackBoostTop(seeker.tasteCeiling), (if (untouched || !(seeker.statesFreeSlots)) then 900 else 1000), (if seeker.statesBodyPrefs then 1350 else 1000), loveBodyLearnedTop(seeker));
    assert lovePackClassCap(seeker, partnerClass, untouched) == lovePackProduct(capFactors);
    var boundFactors := lovePackAnswerFactors(seeker, partner, pair.cheap);
    var count := loveUnstatedCount(seeker.answers, partner);
    assert count >= ownUnstated;
    assert count >= lovePackPartnerUnstated(partner);
    assert count >= unstated;
    LoveUnstatedFactorFalls(unstated, count);
    assert boundFactors.unstated <= capFactors.unstated;
    assert boundFactors.goal == capFactors.goal;
    assert boundFactors.interests <= capFactors.interests;
    assert boundFactors.typeFit <= capFactors.typeFit;
    assert boundFactors.slots <= capFactors.slots;
    assert boundFactors.body <= capFactors.body;
    assert lovePackFactorsAtMost(boundFactors, capFactors);
    lawLovePackProductMonotone_ensures(boundFactors, capFactors);
    lawLovePackPairBound_ensures(seeker, partner, pair);
  }
}

lemma lawLovePackValueBounded_ensures(seeker: LovePackSeeker, partner: LovePackAnswers, pair: LovePackPair)
  ensures (lawLovePackValueBounded(seeker, partner, pair) == true)
{
  lawLovePackProductBounded_ensures(lovePackPairFactors(seeker, partner, pair));
}
