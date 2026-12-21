import { type MemberId } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import { LOVE_DEFAULT_OPTIONS } from "../src/packs/love/options.ts";
import type { LoveProfile } from "../src/packs/love/profile.ts";
import { isNonDrinkerProfile, lovePackCheapOf, loveRedLinesOf } from "../src/packs/love/score.ts";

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
      yes: 1, no: 0, silent: 0, dates: 0, noShows: 0, backouts: 0, negativeFrom: 0,
      contextualBlocks: 0, attendedSlots: [], rated: [], ratedSelf: [], ratedBody: [],
    },
    ...overrides,
  };
}

describe("love score non-drinker consistency and shared interest counting", () => {
  test("isNonDrinkerProfile honors drinking/sober dealbreakers when redLines is omitted", () => {
    const soberByDealbreaker = makeProfile("a", {
      values: { smoking: "never" },
      dealbreakers: ["strict_sober"],
    });
    expect(loveRedLinesOf(soberByDealbreaker, soberByDealbreaker).anyNonDrinker).toBe(true);
    expect(isNonDrinkerProfile(soberByDealbreaker)).toBe(true);

    const nonDrinkerByDealbreaker = makeProfile("b", {
      values: { smoking: "never" },
      dealbreakers: ["non_drinker"],
    });
    expect(isNonDrinkerProfile(nonDrinkerByDealbreaker)).toBe(true);
  });

  test("lovePackCheapOf counts shared interests accurately regardless of order or duplicates", () => {
    const a = makeProfile("a", { interests: ["yoga", "music", "coffee"] });
    const b = makeProfile("b", { interests: ["coffee", "art", "yoga", "music"] });
    expect(lovePackCheapOf(a, b, LOVE_DEFAULT_OPTIONS).sharedInterests).toBe(3);

    const c = makeProfile("c", { interests: ["music", "art"] });
    const d = makeProfile("d", { interests: ["art", "chess"] });
    expect(lovePackCheapOf(c, d, LOVE_DEFAULT_OPTIONS).sharedInterests).toBe(1);

    const many = Array.from({ length: 14 }, (_, i) => `topic_${i}`);
    const dupA = makeProfile("e", { interests: ["coffee", "coffee", ...many] });
    const dupB = makeProfile("f", { interests: ["coffee", "jazz"] });
    expect(lovePackCheapOf(dupA, dupB, LOVE_DEFAULT_OPTIONS).sharedInterests).toBe(1);
  });
});
