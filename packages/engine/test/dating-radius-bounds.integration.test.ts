import { describe, expect, it } from "vitest";
import type { EngineInput } from "../src/index.ts";
import { limitMiles } from "../src/packs/slop/geo.ts";
import { SLOP_DEFAULT_OPTIONS } from "../src/packs/slop/options.ts";
import { slopProfiles } from "../src/packs/slop/profile.ts";
import { missingFields } from "../src/packs/slop/rules.ts";

const NOW = Date.UTC(2026, 5, 15, 12, 0, 0);

function profileWithTags(extraTags: string[]) {
  const input: EngineInput = {
    now: NOW,
    members: [
      {
        id: "ana",
        displayName: "ana",
        city: "nyc",
        joinedAt: NOW - 30 * 86_400_000,
        tags: [
          "romance:is:woman",
          "romance:seeks:man",
          "romance:age:25-38",
          "slop:zip:10003",
          ...extraTags,
        ],
        prefs: {
          optIn: true,
          kinds: ["dating"],
          maxIntrosPerWeek: 3,
          quietHours: null,
          pausedUntil: null,
        },
        blocks: [],
      },
    ],
    events: [],
    history: [],
  };
  return slopProfiles(input, SLOP_DEFAULT_OPTIONS)[0]!;
}

function profileWithMiles(miles: string) {
  return profileWithTags([`slop:scope:radius:${miles}`, `slop:max_miles:${miles}`]);
}

describe("stored dating radius bounds", () => {
  it("treats a stored radius outside 1-200 miles as unknown, not unlimited", () => {
    for (const miles of ["Infinity", "10000", "-5", "abc", ""]) {
      const profile = profileWithMiles(miles);
      expect(profile.scope, miles).toBeUndefined();
      expect(profile.maxMiles, miles).toBeUndefined();
      expect(limitMiles(profile, SLOP_DEFAULT_OPTIONS), miles).toBeUndefined();
      expect(missingFields(profile, SLOP_DEFAULT_OPTIONS, NOW), miles).toContain("distance");
    }
  });

  it("keeps a stored in-bounds radius", () => {
    const profile = profileWithMiles("10");
    expect(profile.scope).toEqual({ mode: "radius", miles: 10 });
    expect(profile.maxMiles).toBe(10);
    expect(limitMiles(profile, SLOP_DEFAULT_OPTIONS)).toBe(10);
    expect(missingFields(profile, SLOP_DEFAULT_OPTIONS, NOW)).not.toContain("distance");
  });

  it("keeps a stored multi-market scope", () => {
    const profile = profileWithTags(["slop:scope:multi:nyc,sf", "slop:max_miles:25"]);
    expect(profile.scope).toEqual({ mode: "multi", markets: ["nyc", "sf"] });
    expect(profile.maxMiles).toBe(25);
    expect(limitMiles(profile, SLOP_DEFAULT_OPTIONS)).toBe(25);
    expect(missingFields(profile, SLOP_DEFAULT_OPTIONS, NOW)).not.toContain("distance");
  });
});
