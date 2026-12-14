import { describe, expect, test } from "vitest";
import { visibleProfiles } from "../src/apps/slop/visible.ts";
import type { SlopSnapshot } from "../src/apps/slop/snapshot.ts";

function profile(tags: string[]) {
  const snap = {
    now: 0,
    members: [{ id: "m1", name: "M", age: 30, homeCity: "sf", state: "normal", prefs: { romanceOptIn: true, categoriesOptIn: ["romance"] } }],
    facets: [{ memberId: "m1", kind: "fact", tags }],
    presence: [], safetyHolds: [], feedback: [],
  } as unknown as SlopSnapshot;
  return visibleProfiles(snap).get("m1");
}

describe("visible profile numeric tags", () => {
  test("blank/infinite/negative values stay unset", () => {
    const p = profile(["romance:age:25-", "slop:scope:radius:Infinity", "slop:max_miles:-5"]);
    expect(p?.ageRange).toBeUndefined();
    expect(p?.scope).toBeUndefined();
    expect(p?.maxMiles).toBeUndefined();
  });
  test("finite-but-huge values above the onboarding bounds stay unset", () => {
    const p = profile(["romance:age:18-1e9", "slop:scope:radius:1e9", "slop:max_miles:1e9"]);
    expect(p?.ageRange).toBeUndefined();
    expect(p?.scope).toBeUndefined();
    expect(p?.maxMiles).toBeUndefined();
    const edge = profile(["romance:age:18-99", "slop:scope:radius:200", "slop:max_miles:200"]);
    expect(edge?.ageRange).toEqual([18, 99]);
    expect(edge?.scope).toEqual({ mode: "radius", zip: "", miles: 200 });
    expect(edge?.maxMiles).toBe(200);
  });
  test("valid values still parse and multi-city scope dedupes", () => {
    const p = profile(["romance:age:25-35", "slop:scope:multi:SF, sf ,nyc", "slop:max_miles:10"]);
    expect(p?.ageRange).toEqual([25, 35]);
    expect(p?.scope).toEqual({ mode: "multi_city", cities: ["sf", "nyc"] });
    expect(p?.maxMiles).toBe(10);
  });
});
