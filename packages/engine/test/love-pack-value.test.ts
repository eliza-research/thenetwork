// spec/lovePackValue.md, "Story: Value a first date from stated answers"
import { type MemberId } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import {
  loveActivityFactor,
  loveBodyFactor,
  loveBodyLearnedFactor,
  loveGoalFactor,
  loveHabitClash,
  loveHiddenDrinking,
  loveHiddenHasKids,
  loveHiddenPolitics,
  loveHiddenReligion,
  loveHiddenSmoking,
  loveHiddenWantsKids,
  loveInterestFactor,
  loveKidsClash,
  lovePackBoost,
  lovePackProduct,
  lovePackScale,
  lovePackValue as generatedLovePackValue,
  lovePoliticsClash,
  loveReligionClash,
  loveSlotsFactor,
  loveTypeCeiling,
  loveUnstatedCount,
  loveUnstatedFactor,
  lawLovePackProductBounded,
  lawLovePackProductMonotone,
  lawLovePackValueBounded,
  type LovePackAnswers,
  type LovePackFactors,
  type LovePackPair,
  type LovePackSeeker,
} from "../../core/src/generated/lovePackValue.ts";
import { LOVE_DEFAULT_OPTIONS } from "../src/packs/love/options.ts";
import type { LoveProfile } from "../src/packs/love/profile.ts";
import { lovePackAnswersOf, lovePackValue } from "../src/packs/love/score.ts";

const alignedAnswers: LovePackAnswers = {
  goal: "LoveGoalLongTerm",
  smoking: "LoveHabitNever",
  drinking: "LoveHabitOccasional",
  religionImportance: 1,
  politics: "LovePoliticsLeft",
  hasKids: "LoveKidsNo",
  wantsKids: "LoveKidsYes",
};

const baseSeeker: LovePackSeeker = {
  answers: alignedAnswers,
  statesDealbreakers: true,
  statesType: false,
  statesBodyPrefs: false,
  statesFreeSlots: true,
  tasteCeiling: 1000,
  bodyLearnedCeiling: 1000,
};

const basePair: LovePackPair = {
  cheap: { sharedInterests: 2, typeFit: 1000, bodyFit: "LoveBodyUnrated", slots: "LoveSlotsShared" },
  activityMiss: false,
  taste: 1000,
  bodyLearned: 1000,
};

function makeProfile(id: string, overrides: Partial<LoveProfile> = {}): LoveProfile {
  return {
    id: id as MemberId,
    age: 30,
    adult: true,
    optedIn: true,
    paused: false,
    homeMarket: "nyc",
    zipUnknown: false,
    seeks: ["woman"],
    shownTo: [],
    dealbreakers: [],
    goal: "long_term",
    values: {
      smoking: "never",
      drinking: "social",
      hasKids: "no",
      wantsKids: "yes",
      religionImportance: 1,
      politics: "left",
    },
    interests: ["coffee", "jazz"],
    shareableInterests: ["coffee", "jazz"],
    activities: ["coffee"],
    free: ["thu_eve"],
    wantsBody: [],
    safety: [],
    verification: [],
    silentAsks: [],
    openAsks: [],
    askCounts: {},
    visiting: [],
    interestFacet: new Map(),
    history: {
      yes: 0, no: 0, silent: 0, dates: 0, noShows: 0, backouts: 0, negativeFrom: 0,
      contextualBlocks: 0, attendedSlots: [], rated: [], ratedSelf: [], ratedBody: [],
    },
    ...overrides,
  };
}

describe("lovePackValue stated answers, hidden dealbreakers, ceilings, and product", () => {
  test("every non-drinker drinking answer reads as never, matching the tag vocabulary", () => {
    for (const drinking of ["none", "never", "nondrinker", "non_drinker", "NONE", " none ", "sober"]) {
      const p = makeProfile(drinking, { values: { drinking } });
      expect(lovePackAnswersOf(p).drinking).toBe("LoveHabitNever");
    }
    const social = makeProfile("social", { values: { drinking: "social", smoking: "none" } });
    expect(lovePackAnswersOf(social).drinking).toBe("LoveHabitOccasional");
    expect(lovePackAnswersOf(social).smoking).toBe("LoveHabitNever");
    for (const drinking of ["regular", " regular ", "REGULAR"]) {
      const regular = makeProfile(drinking, { values: { drinking } });
      expect(lovePackAnswersOf(regular).drinking).toBe("LoveHabitRegular");
    }
    expect(lovePackAnswersOf(makeProfile("unstated", { values: {} })).drinking).toBe("LoveHabitUnstated");
  });

  test("stated answer tables match exact permille factors and unstated answers apply small doubt", () => {
    expect(loveGoalFactor("LoveGoalLongTerm", "LoveGoalLongTerm")).toBe(1000);
    expect(loveGoalFactor("LoveGoalCasual", "LoveGoalLongTerm")).toBe(600);
    expect(loveGoalFactor("LoveGoalLongTerm", "LoveGoalCasual")).toBe(600);
    expect(loveGoalFactor("LoveGoalUnsure", "LoveGoalLongTerm")).toBe(850);
    expect(loveGoalFactor("LoveGoalUnstated", "LoveGoalLongTerm")).toBe(850);

    expect(loveHabitClash("LoveHabitNever", "LoveHabitRegular", 800)).toBe(800);
    expect(loveHabitClash("LoveHabitNever", "LoveHabitOccasional", 800)).toBe(1000);
    expect(loveHabitClash("LoveHabitRegular", "LoveHabitNever", 850)).toBe(850);

    expect(loveReligionClash(0, 2)).toBe(850);
    expect(loveReligionClash(1, 2)).toBe(1000);
    expect(loveReligionClash(-1, 3)).toBe(1000);

    expect(lovePoliticsClash("LovePoliticsLeft", "LovePoliticsRight")).toBe(750);
    expect(lovePoliticsClash("LovePoliticsLeft", "LovePoliticsMiddle")).toBe(1000);

    // Wants-kids clash counts for non-casual seeker, ignored for casual seeker
    const noKids: LovePackAnswers = { ...alignedAnswers, wantsKids: "LoveKidsNo" };
    expect(loveKidsClash(alignedAnswers, noKids)).toBe(700);
    expect(loveKidsClash({ ...alignedAnswers, goal: "LoveGoalCasual" }, noKids)).toBe(1000);

    // Unstated count & doubt factor 0..5
    expect(loveUnstatedCount(alignedAnswers, alignedAnswers)).toBe(0);
    const allUnstated: LovePackAnswers = {
      goal: "LoveGoalUnstated", smoking: "LoveHabitUnstated", drinking: "LoveHabitUnstated",
      religionImportance: -1, politics: "LovePoliticsUnstated", hasKids: "LoveKidsUnstated", wantsKids: "LoveKidsUnstated",
    };
    expect(loveUnstatedCount(alignedAnswers, allUnstated)).toBe(5);
    expect([0, 1, 2, 3, 4, 5].map(loveUnstatedFactor)).toEqual([1000, 970, 941, 913, 885, 859]);
  });

  test("hidden dealbreakers lower score only when seeker stated no dealbreakers; shared interests, activity, slots, body and ceilings apply", () => {
    const smokerDrinkerPartner: LovePackAnswers = {
      goal: "LoveGoalLongTerm", smoking: "LoveHabitRegular", drinking: "LoveHabitRegular",
      religionImportance: 3, politics: "LovePoliticsRight", hasKids: "LoveKidsYes", wantsKids: "LoveKidsNo",
    };
    expect(loveHiddenSmoking(alignedAnswers, smokerDrinkerPartner)).toBe(720);
    expect(loveHiddenDrinking(alignedAnswers, smokerDrinkerPartner)).toBe(877);
    expect(loveHiddenHasKids(alignedAnswers, smokerDrinkerPartner)).toBe(906);
    expect(loveHiddenWantsKids(alignedAnswers, smokerDrinkerPartner)).toBe(720);
    expect(loveHiddenReligion({ ...alignedAnswers, religionImportance: 0 }, smokerDrinkerPartner)).toBe(877);
    expect(loveHiddenReligion({ ...alignedAnswers, religionImportance: 2 }, { ...smokerDrinkerPartner, religionImportance: 0 })).toBe(720);
    expect(loveHiddenPolitics(alignedAnswers, smokerDrinkerPartner)).toBe(720);

    const withStatedDb = generatedLovePackValue({ ...baseSeeker, statesDealbreakers: true }, smokerDrinkerPartner, basePair);
    const withoutStatedDb = generatedLovePackValue({ ...baseSeeker, statesDealbreakers: false }, smokerDrinkerPartner, basePair);
    expect(withoutStatedDb).toBeLessThan(withStatedDb);

    // Fixed tables for interests, activity, slots, body type
    expect([0, 1, 2, 4].map(loveInterestFactor)).toEqual([880, 950, 1000, 1000]);
    expect(loveActivityFactor(true)).toBe(920);
    expect(loveActivityFactor(false)).toBe(1000);
    expect(loveSlotsFactor(false, "LoveSlotsShared")).toBe(900);
    expect(loveSlotsFactor(true, "LoveSlotsShared")).toBe(1000);
    expect(loveSlotsFactor(true, "LoveSlotsApart")).toBe(750);
    expect(loveSlotsFactor(true, "LoveSlotsUnknown")).toBe(900);
    expect(loveBodyFactor(false, "LoveBodyWanted")).toBe(1000);
    expect(loveBodyFactor(true, "LoveBodyWanted")).toBe(1350);
    expect(loveBodyFactor(true, "LoveBodyNotWanted")).toBe(741);
    expect(loveBodyFactor(true, "LoveBodyUnrated")).toBe(1000);

    // Measured factor ceilings & revealed body-type disabled when stated body prefs exist
    expect(loveTypeCeiling).toBe(1222);
    expect(lovePackBoost(5000, 1500)).toBe(1500);
    expect(lovePackBoost(-10, 1500)).toBe(0);
    expect(loveBodyLearnedFactor({ ...baseSeeker, statesBodyPrefs: true, bodyLearnedCeiling: 2000 }, 1800)).toBe(1000);
    expect(loveBodyLearnedFactor({ ...baseSeeker, statesBodyPrefs: false, bodyLearnedCeiling: 2000 }, 1800)).toBe(1800);
  });

  test("product is bounded in [0, 1000], monotone in factors, and shell lovePackValue ranks aligned partners above clashed or unknown partners", () => {
    const neutral: LovePackFactors = {
      goal: 1000, smoking: 1000, drinking: 1000, religion: 1000, politics: 1000, kids: 1000, unstated: 1000,
      hiddenSmoking: 1000, hiddenDrinking: 1000, hiddenHasKids: 1000, hiddenWantsKids: 1000, hiddenReligion: 1000, hiddenPolitics: 1000,
      interests: 1000, activity: 1000, typeFit: 1000, taste: 1000, slots: 1000, body: 1000, bodyLearned: 1000,
    };
    const lower: LovePackFactors = { ...neutral, goal: 600, interests: 880, slots: 750 };
    expect(lovePackProduct(neutral)).toBe(lovePackScale);
    expect(lawLovePackProductBounded(lower)).toBe(true);
    expect(lawLovePackProductMonotone(lower, neutral)).toBe(true);
    expect(lawLovePackValueBounded(baseSeeker, alignedAnswers, basePair)).toBe(true);

    // Production love/score.ts shell
    const a = makeProfile("a");
    const aligned = makeProfile("b");
    const unknown = makeProfile("c", { goal: undefined, values: {} });
    const clashed = makeProfile("d", {
      goal: "casual",
      values: { smoking: "regular", drinking: "regular", hasKids: "yes", wantsKids: "no", religionImportance: 3, politics: "right" },
      interests: [],
      free: ["sun_day"],
    });
    const vAligned = lovePackValue(a, aligned, LOVE_DEFAULT_OPTIONS);
    const vUnknown = lovePackValue(a, unknown, LOVE_DEFAULT_OPTIONS);
    const vClashed = lovePackValue(a, clashed, LOVE_DEFAULT_OPTIONS);
    expect(vAligned).toBe(1000);
    expect(vUnknown).toBeGreaterThan(0);
    expect(vUnknown).toBeLessThan(vAligned);
    expect(vClashed).toBeLessThan(vUnknown);
  });
});
