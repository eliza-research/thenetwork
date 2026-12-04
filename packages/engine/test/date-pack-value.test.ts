// spec/datePackValue.md, "Story: Value a first date from stated answers"
import { type MemberId } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import {
  dateActivityFactor,
  dateBodyFactor,
  dateBodyLearnedFactor,
  dateGoalFactor,
  dateHabitClash,
  dateHiddenDrinking,
  dateHiddenHasKids,
  dateHiddenPolitics,
  dateHiddenReligion,
  dateHiddenSmoking,
  dateHiddenWantsKids,
  dateInterestFactor,
  dateKidsClash,
  datePackBoost,
  datePackProduct,
  datePackScale,
  datePackValue as generatedDatePackValue,
  datePoliticsClash,
  dateReligionClash,
  dateSlotsFactor,
  dateTypeCeiling,
  dateUnstatedCount,
  dateUnstatedFactor,
  lawDatePackProductBounded,
  lawDatePackProductMonotone,
  lawDatePackValueBounded,
  type DatePackAnswers,
  type DatePackFactors,
  type DatePackPair,
  type DatePackSeeker,
} from "../../core/src/generated/datePackValue.ts";
import { SLOP_DEFAULT_OPTIONS } from "../src/packs/dating/options.ts";
import type { SlopProfile } from "../src/packs/dating/profile.ts";
import { datePackValue } from "../src/packs/dating/score.ts";

const alignedAnswers: DatePackAnswers = {
  goal: "DateGoalLongTerm",
  smoking: "DateHabitNever",
  drinking: "DateHabitOccasional",
  religionImportance: 1,
  politics: "DatePoliticsLeft",
  hasKids: "DateKidsNo",
  wantsKids: "DateKidsYes",
};

const baseSeeker: DatePackSeeker = {
  answers: alignedAnswers,
  statesDealbreakers: true,
  statesType: false,
  statesBodyPrefs: false,
  statesFreeSlots: true,
  tasteCeiling: 1000,
  bodyLearnedCeiling: 1000,
};

const basePair: DatePackPair = {
  cheap: { sharedInterests: 2, typeFit: 1000, bodyFit: "DateBodyUnrated", slots: "DateSlotsShared" },
  activityMiss: false,
  taste: 1000,
  bodyLearned: 1000,
};

function makeProfile(id: string, overrides: Partial<SlopProfile> = {}): SlopProfile {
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

describe("datePackValue stated answers, hidden dealbreakers, ceilings, and product", () => {
  test("stated answer tables match exact permille factors and unstated answers apply small doubt", () => {
    expect(dateGoalFactor("DateGoalLongTerm", "DateGoalLongTerm")).toBe(1000);
    expect(dateGoalFactor("DateGoalCasual", "DateGoalLongTerm")).toBe(600);
    expect(dateGoalFactor("DateGoalLongTerm", "DateGoalCasual")).toBe(600);
    expect(dateGoalFactor("DateGoalUnsure", "DateGoalLongTerm")).toBe(850);
    expect(dateGoalFactor("DateGoalUnstated", "DateGoalLongTerm")).toBe(850);

    expect(dateHabitClash("DateHabitNever", "DateHabitRegular", 800)).toBe(800);
    expect(dateHabitClash("DateHabitNever", "DateHabitOccasional", 800)).toBe(1000);
    expect(dateHabitClash("DateHabitRegular", "DateHabitNever", 850)).toBe(850);

    expect(dateReligionClash(0, 2)).toBe(850);
    expect(dateReligionClash(1, 2)).toBe(1000);
    expect(dateReligionClash(-1, 3)).toBe(1000);

    expect(datePoliticsClash("DatePoliticsLeft", "DatePoliticsRight")).toBe(750);
    expect(datePoliticsClash("DatePoliticsLeft", "DatePoliticsMiddle")).toBe(1000);

    // Wants-kids clash counts for non-casual seeker, ignored for casual seeker
    const noKids: DatePackAnswers = { ...alignedAnswers, wantsKids: "DateKidsNo" };
    expect(dateKidsClash(alignedAnswers, noKids)).toBe(700);
    expect(dateKidsClash({ ...alignedAnswers, goal: "DateGoalCasual" }, noKids)).toBe(1000);

    // Unstated count & doubt factor 0..5
    expect(dateUnstatedCount(alignedAnswers, alignedAnswers)).toBe(0);
    const allUnstated: DatePackAnswers = {
      goal: "DateGoalUnstated", smoking: "DateHabitUnstated", drinking: "DateHabitUnstated",
      religionImportance: -1, politics: "DatePoliticsUnstated", hasKids: "DateKidsUnstated", wantsKids: "DateKidsUnstated",
    };
    expect(dateUnstatedCount(alignedAnswers, allUnstated)).toBe(5);
    expect([0, 1, 2, 3, 4, 5].map(dateUnstatedFactor)).toEqual([1000, 970, 941, 913, 885, 859]);
  });

  test("hidden dealbreakers lower score only when seeker stated no dealbreakers; shared interests, activity, slots, body and ceilings apply", () => {
    const smokerDrinkerPartner: DatePackAnswers = {
      goal: "DateGoalLongTerm", smoking: "DateHabitRegular", drinking: "DateHabitRegular",
      religionImportance: 3, politics: "DatePoliticsRight", hasKids: "DateKidsYes", wantsKids: "DateKidsNo",
    };
    expect(dateHiddenSmoking(alignedAnswers, smokerDrinkerPartner)).toBe(720);
    expect(dateHiddenDrinking(alignedAnswers, smokerDrinkerPartner)).toBe(877);
    expect(dateHiddenHasKids(alignedAnswers, smokerDrinkerPartner)).toBe(906);
    expect(dateHiddenWantsKids(alignedAnswers, smokerDrinkerPartner)).toBe(720);
    expect(dateHiddenReligion({ ...alignedAnswers, religionImportance: 0 }, smokerDrinkerPartner)).toBe(877);
    expect(dateHiddenReligion({ ...alignedAnswers, religionImportance: 2 }, { ...smokerDrinkerPartner, religionImportance: 0 })).toBe(720);
    expect(dateHiddenPolitics(alignedAnswers, smokerDrinkerPartner)).toBe(720);

    const withStatedDb = generatedDatePackValue({ ...baseSeeker, statesDealbreakers: true }, smokerDrinkerPartner, basePair);
    const withoutStatedDb = generatedDatePackValue({ ...baseSeeker, statesDealbreakers: false }, smokerDrinkerPartner, basePair);
    expect(withoutStatedDb).toBeLessThan(withStatedDb);

    // Fixed tables for interests, activity, slots, body type
    expect([0, 1, 2, 4].map(dateInterestFactor)).toEqual([880, 950, 1000, 1000]);
    expect(dateActivityFactor(true)).toBe(920);
    expect(dateActivityFactor(false)).toBe(1000);
    expect(dateSlotsFactor(false, "DateSlotsShared")).toBe(900);
    expect(dateSlotsFactor(true, "DateSlotsShared")).toBe(1000);
    expect(dateSlotsFactor(true, "DateSlotsApart")).toBe(750);
    expect(dateSlotsFactor(true, "DateSlotsUnknown")).toBe(900);
    expect(dateBodyFactor(false, "DateBodyWanted")).toBe(1000);
    expect(dateBodyFactor(true, "DateBodyWanted")).toBe(1350);
    expect(dateBodyFactor(true, "DateBodyNotWanted")).toBe(741);
    expect(dateBodyFactor(true, "DateBodyUnrated")).toBe(1000);

    // Measured factor ceilings & revealed body-type disabled when stated body prefs exist
    expect(dateTypeCeiling).toBe(1222);
    expect(datePackBoost(5000, 1500)).toBe(1500);
    expect(datePackBoost(-10, 1500)).toBe(0);
    expect(dateBodyLearnedFactor({ ...baseSeeker, statesBodyPrefs: true, bodyLearnedCeiling: 2000 }, 1800)).toBe(1000);
    expect(dateBodyLearnedFactor({ ...baseSeeker, statesBodyPrefs: false, bodyLearnedCeiling: 2000 }, 1800)).toBe(1800);
  });

  test("product is bounded in [0, 1000], monotone in factors, and shell datePackValue ranks aligned partners above clashed or unknown partners", () => {
    const neutral: DatePackFactors = {
      goal: 1000, smoking: 1000, drinking: 1000, religion: 1000, politics: 1000, kids: 1000, unstated: 1000,
      hiddenSmoking: 1000, hiddenDrinking: 1000, hiddenHasKids: 1000, hiddenWantsKids: 1000, hiddenReligion: 1000, hiddenPolitics: 1000,
      interests: 1000, activity: 1000, typeFit: 1000, taste: 1000, slots: 1000, body: 1000, bodyLearned: 1000,
    };
    const lower: DatePackFactors = { ...neutral, goal: 600, interests: 880, slots: 750 };
    expect(datePackProduct(neutral)).toBe(datePackScale);
    expect(lawDatePackProductBounded(lower)).toBe(true);
    expect(lawDatePackProductMonotone(lower, neutral)).toBe(true);
    expect(lawDatePackValueBounded(baseSeeker, alignedAnswers, basePair)).toBe(true);

    // Production slop/score.ts shell
    const a = makeProfile("a");
    const aligned = makeProfile("b");
    const unknown = makeProfile("c", { goal: undefined, values: {} });
    const clashed = makeProfile("d", {
      goal: "casual",
      values: { smoking: "regular", drinking: "regular", hasKids: "yes", wantsKids: "no", religionImportance: 3, politics: "right" },
      interests: [],
      free: ["sun_day"],
    });
    const vAligned = datePackValue(a, aligned, SLOP_DEFAULT_OPTIONS);
    const vUnknown = datePackValue(a, unknown, SLOP_DEFAULT_OPTIONS);
    const vClashed = datePackValue(a, clashed, SLOP_DEFAULT_OPTIONS);
    expect(vAligned).toBe(1000);
    expect(vUnknown).toBeGreaterThan(0);
    expect(vUnknown).toBeLessThan(vAligned);
    expect(vClashed).toBeLessThan(vUnknown);
  });
});
