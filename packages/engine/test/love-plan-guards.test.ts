import { describe, expect, it } from "vitest";
import { seedVenuesForCity, type MemberId, type VenueRecord } from "@thenetwork/core";
import { planFirstDate, planFromInput, probePhotoRefs } from "../src/packs/love/plan.ts";
import type { LoveProfile } from "../src/packs/love/profile.ts";
import type { EngineInput } from "../src/types.ts";

function makeProfile(id: string, overrides: Partial<LoveProfile> = {}): LoveProfile {
  return {
    id: id as MemberId,
    adult: true,
    age: 29,
    optedIn: true,
    paused: false,
    zip: "10001",
    homeMarket: "nyc",
    visiting: [],
    maxMiles: 25,
    zipUnknown: false,
    is: "woman",
    seeks: ["man"],
    shownTo: ["man"],
    ageRange: [24, 38],
    goal: "long_term",
    values: {},
    dealbreakers: [],
    interests: ["coffee", "books"],
    shareableInterests: ["coffee", "books"],
    activities: ["drinks"],
    free: ["thu_eve", "sat_day"],
    wantsBody: [],
    safety: [],
    verification: ["verify:age:pass", "verify:liveness:pass"],
    silentAsks: [],
    openAsks: [],
    askCounts: {},
    history: { attendedSlots: [], dates: 0, noShows: 0, reports: 0, negativeFrom: 0, contextualBlocks: 0, yes: 0, no: 0, silent: 0 },
    ...overrides,
  } as unknown as LoveProfile;
}

describe("love plan hardening", () => {
  it("propagates profile lowNoise red-lines into venue selection and keeps sober activity consistent", () => {
    const a = makeProfile("m-a", {
      activities: ["drinks"],
      redLines: { strictSober: true, nonDrinker: true, lowWalking: false, lowNoise: true, daytimeOnly: false },
    });
    const b = makeProfile("m-b", { is: "man", seeks: ["woman"], shownTo: ["woman"], activities: ["drinks"] });
    const [seedVenue] = seedVenuesForCity("nyc").filter(v => !v.isBarOnly && v.alcoholOptional);
    expect(seedVenue).toBeDefined();
    const loudCafe: VenueRecord = { ...seedVenue!, id: "v-loud-cafe", name: "Booming Espresso Bar", noiseLevel: "loud", isBarOnly: false, alcoholOptional: true };
    const quietCafe: VenueRecord = { ...seedVenue!, id: "v-quiet-cafe", name: "Quiet Tea Room", noiseLevel: "quiet", isBarOnly: false, alcoholOptional: true };
    const plan = planFirstDate(a, b, ["nyc"], undefined, {
      city: "nyc",
      venues: [loudCafe, quietCafe],
    });
    expect(plan).not.toBeNull();
    // Sober override must update activity alongside venue rather than returning activity: "drinks"
    expect(plan!.activity).toBe("coffee");
    // Profile lowNoise red-line must propagate even without memberPrefs override
    expect(plan!.venueRecord?.id).toBe("v-quiet-cafe");

    // With only a loud venue available, lowNoise red-line must exclude it (fails on base where lowNoise is dropped)
    const loudOnlyPlan = planFirstDate(a, b, ["nyc"], undefined, {
      city: "nyc",
      venues: [loudCafe],
    });
    expect(loudOnlyPlan).not.toBeNull();
    expect(loudOnlyPlan!.venueRecord).toBeUndefined();
  });

  it("fails closed in planFromInput on non-finite now or malformed safetyHolds bounds", () => {
    const baseInput = {
      now: Date.UTC(2026, 10, 1, 12, 0, 0),
      members: [
        { id: "m-1" as MemberId, city: "nyc", neighborhood: "brooklyn", age: 29, optedIn: true, status: "active" },
        { id: "m-2" as MemberId, city: "nyc", neighborhood: "brooklyn", age: 30, optedIn: true, status: "active" },
      ],
      facets: [],
      intents: [],
      presence: [],
      edges: [],
      recentProposals: [],
      interactions: [],
      safetyHolds: [{ memberId: "m-1" as MemberId, from: 0, to: Number.NaN, reason: "pending review" }],
    } as unknown as EngineInput;
    expect(planFromInput(baseInput, "m-1" as MemberId, "m-2" as MemberId, ["nyc"])).toBeNull();
    expect(planFromInput({ ...baseInput, now: Number.NaN, safetyHolds: [] }, "m-1" as MemberId, "m-2" as MemberId, ["nyc"])).toBeNull();
    expect(planFromInput({ ...baseInput, safetyHolds: [null] as unknown as EngineInput["safetyHolds"] }, "m-1" as MemberId, "m-2" as MemberId, ["nyc"])).toBeNull();
    expect(planFromInput({ ...baseInput, safetyHolds: "bad" as unknown as EngineInput["safetyHolds"] }, "m-1" as MemberId, "m-2" as MemberId, ["nyc"])).toBeNull();
  });

  it("requires strict boolean photoConsent in probePhotoRefs and handles malformed photoIds", () => {
    expect(
      probePhotoRefs(
        { age: 28, photoConsent: "false" as unknown as boolean, photoIds: ["ph_abcdef"] },
        { age: 29 },
      ),
    ).toEqual([]);
    expect(
      probePhotoRefs(
        { age: 28, photoConsent: true, photoIds: null as unknown as string[] },
        { age: 29 },
      ),
    ).toEqual([]);
    expect(
      probePhotoRefs(
        { age: 28, photoConsent: true, photoIds: ["ph_abcdef", "ph_abcdef"] },
        { age: 29 },
      ),
    ).toEqual([{ id: "ph_abcdef" }]);
  });
});
