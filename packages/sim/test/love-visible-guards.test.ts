import { describe, expect, it } from "vitest";
import type { MemberId } from "@thenetwork/core";
import { visibleMutualCities, visibleProfiles, type VisibleProfile } from "../src/apps/love/visible.ts";
import type { LoveSnapshot } from "../src/apps/love/snapshot.ts";
import type { LoveCity } from "../src/apps/love/geo.ts";

describe("love visible profile hardening", () => {
  it("ignores malformed scope, maxMiles, traits, empty interest tags, and non-finite presence windows", () => {
    const snap = {
      now: Date.UTC(2026, 10, 1, 12, 0, 0),
      members: [
        {
          id: "m-1" as MemberId,
          name: "A",
          age: 29,
          homeCity: "nyc",
          state: "normal",
          prefs: { romanceOptIn: true },
        },
        {
          id: "m-2" as MemberId,
          name: "B",
          age: 30,
          homeCity: "nyc",
          state: "normal",
          prefs: { romanceOptIn: true },
        },
      ],
      facets: [
        { id: "f1", memberId: "m-1", kind: "preference", tags: ["love:scope:unknown_mode"], scope: "agent_private" },
        { id: "f2", memberId: "m-1", kind: "preference", tags: ["love:max_miles:abc"], scope: "agent_private" },
        { id: "f3", memberId: "m-1", kind: "interest", tags: [], scope: "shareable" },
        { id: "f4", memberId: "m-1", kind: "interest", tags: ["coffee"], scope: "shareable" },
        { id: "f5", memberId: "m-2", kind: "preference", tags: ["love:scope:radius:notanumber"], scope: "agent_private" },
        { id: "f6", memberId: "m-2", kind: "preference", tags: ["love:wants:a=1", "love:wants:b=bad", "love:wants:c=1", "love:wants:d=1", "love:wants:e=1", "love:wants:f=1"], scope: "agent_private" },
      ],
      presence: [
        { memberId: "m-1", type: "temporary", city: "sf", from: Number.NaN, to: Date.UTC(2026, 11, 1) },
        { memberId: "m-1", type: "temporary", city: "la", from: 0, to: Date.UTC(2026, 11, 1) },
        { memberId: "m-1", type: "temporary", city: "la", from: 0, to: Date.UTC(2026, 11, 1) },
      ],
    } as unknown as LoveSnapshot;

    const map = visibleProfiles(snap);
    const p1 = map.get("m-1" as MemberId)!;
    const p2 = map.get("m-2" as MemberId)!;
    expect(p1.scope).toBeUndefined();
    expect(p1.maxMiles).toBeUndefined();
    expect(p1.interests).toEqual(["coffee"]);
    expect(p1.shareableInterests).toEqual(["coffee"]);
    expect(p1.visiting).toEqual(["la"]);
    expect(p2.scope).toBeUndefined();
    expect(p2.wantsTraits).toBeUndefined();
  });

  it("fails closed in visibleMutualCities on NaN ages/bounds and Object.prototype city keys", () => {
    const base = (id: string, age: number, matchGender: "woman" | "man", seeks: ("woman" | "man")[]): VisibleProfile => ({
      id: id as MemberId,
      name: id,
      age,
      matchable: true,
      paused: false,
      homeZip: "10001",
      homeCity: "nyc",
      matchGender,
      seeks,
      love: {
        is: matchGender === "woman" ? "w" : "m",
        seeks: seeks[0] === "woman" ? "w" : "m",
      } as unknown as VisibleProfile["love"],
      values: {},
      dealbreakers: [],
      interests: [],
      shareableInterests: [],
      activities: [],
      usuallyFree: [],
      safetySignals: [],
      visiting: [],
    });

    const a = base("m-a", 29, "woman", ["man"]);
    const bNanAge = base("m-b", Number.NaN, "man", ["woman"]);
    expect(visibleMutualCities(a, bNanAge)).toEqual([]);

    const bNanRange: VisibleProfile = { ...base("m-b2", 30, "man", ["woman"]), ageRange: [Number.NaN, 40] };
    expect(visibleMutualCities(a, bNanRange)).toEqual([]);

    const protoCity = "toString" as unknown as LoveCity;
    const aProto: VisibleProfile = { ...a, visiting: [protoCity] };
    const bProto: VisibleProfile = { ...base("m-b3", 30, "man", ["woman"]), visiting: [protoCity] };
    expect(visibleMutualCities(aProto, bProto)).not.toContain(protoCity);
  });
});
