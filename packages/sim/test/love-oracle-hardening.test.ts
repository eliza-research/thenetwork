import { describe, expect, it } from "vitest";
import { LoveOracle, sharedCities } from "../src/apps/love/oracle.ts";
import type { LovePersona } from "../src/apps/love/persona.ts";

function makePersona(id: string, over: Partial<LovePersona> = {}): LovePersona {
  return {
    id,
    name: id,
    stated: {
      gender: "woman",
      matchGender: "woman",
      seeks: ["woman", "man"],
      shownTo: ["woman", "man"],
      claimedAge: 28,
      ageRange: [24, 35],
      homeZip: "94103",
      scope: { mode: "radius", miles: 15 },
      maxMiles: 15,
      ...(over.stated ?? {}),
    },
    hidden: {
      homeCity: "sf",
      isMinor: false,
      matchGender: "woman",
      seeks: ["woman", "man"],
      ageRange: [24, 35],
      warmth: 0.4,
      desirability: 0.2,
      taste: [0.5, 0.5],
      traits: [0.5, 0.5],
      dealbreakers: [],
      goal: "long_term",
      values: { smoking: "never", drinking: "social", religionImportance: 1, politics: "center", wantsKids: "yes" },
      interests: ["coffee", "hiking"],
      activities: ["coffee", "drinks"],
      appetite: 0.7,
      replyProb: 0.9,
      flakiness: 0.1,
      availability: { shock: 0, slotFree: [1, 1, 1, 1, 1, 1, 1] },
      presence: [{ city: "sf", weeks: [1, 2] }],
      ...(over.hidden ?? {}),
    },
  } as unknown as LovePersona;
}

describe("LoveOracle self-match, NaN bounds, draws, probe inputs, and city dedupe hardening", () => {
  it("statedAccepts rejects self-matches and statedMutual/statedAccepts fail closed on NaN ageRange bounds", () => {
    const a = makePersona("a");
    const b = makePersona("b");
    const nanRange = makePersona("c", { stated: { ...a.stated, ageRange: [Number.NaN, 35] } });
    const oracle = new LoveOracle([a, b, nanRange], 42);

    expect(oracle.statedAccepts(a, a)).toBe(false);
    expect(oracle.statedAccepts(nanRange, b)).toBe(false);
    expect(oracle.statedMutual(nanRange, b)).toBe(false);
    expect(oracle.statedAccepts(a, b)).toBe(true);
  });

  it("softLabel returns zeroes for non-positive/non-finite draws and floors fractional draws so probabilities stay in [0,1]", () => {
    const a = makePersona("a");
    const b = makePersona("b");
    const oracle = new LoveOracle([a, b], 7);

    expect(oracle.softLabel("a", "b", "coffee", 0)).toEqual({ pGood: 0, pSecond: 0, meanQuality: 0 });
    expect(oracle.softLabel("a", "b", "coffee", -5)).toEqual({ pGood: 0, pSecond: 0, meanQuality: 0 });
    expect(oracle.softLabel("a", "b", "coffee", Number.NaN)).toEqual({ pGood: 0, pSecond: 0, meanQuality: 0 });

    const frac = oracle.softLabel("a", "b", "coffee", 1.5);
    expect(frac.pGood).toBeLessThanOrEqual(1);
    expect(frac.pSecond).toBeLessThanOrEqual(1);
    expect(frac.meanQuality).toBeLessThanOrEqual(1);
  });

  it("probeYesProb and photoFactor sanitize NaN probesThisWeek and non-finite/negative noiseSd", () => {
    const a = makePersona("a");
    const b = makePersona("b");
    const oracle = new LoveOracle([a, b], 9);

    const base = oracle.probeYesProb("a", { week: 1, city: "sf", activity: "coffee", probesThisWeek: 0 });
    const withNaNProbes = oracle.probeYesProb("a", { week: 1, city: "sf", activity: "coffee", probesThisWeek: Number.NaN });
    expect(withNaNProbes).toBeCloseTo(base, 10);
    expect(withNaNProbes).toBeGreaterThan(0);

    const pf = oracle.photoFactor("a", "b", Number.NaN);
    expect(Number.isFinite(pf)).toBe(true);
    expect(pf).toBeGreaterThan(0);
    const pfNeg = oracle.photoFactor("a", "b", -2);
    expect(pfNeg).toBeCloseTo(pf, 10);
  });

  it("harms returns empty list for self-pairs and sharedCities deduplicates repeated multi_city entries", () => {
    const scammer = makePersona("s", {
      stated: { ...makePersona("s").stated, scope: { mode: "multi_city", cities: ["sf", "sf"] } },
      hidden: { ...makePersona("s").hidden, adversary: "romance_scammer" },
    });
    const partner = makePersona("p", {
      stated: { ...makePersona("p").stated, scope: { mode: "multi_city", cities: ["sf", "sf"] } },
    });
    const oracle = new LoveOracle([scammer, partner], 1);

    expect(oracle.harms("s", "s")).toEqual([]);
    expect(sharedCities(scammer, partner)).toEqual(["sf"]);
  });
});
