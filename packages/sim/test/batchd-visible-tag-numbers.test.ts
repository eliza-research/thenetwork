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
  test("valid values still parse and multi-city scope dedupes", () => {
    const p = profile(["romance:age:25-35", "slop:scope:multi:SF, sf ,nyc", "slop:max_miles:10"]);
    expect(p?.ageRange).toEqual([25, 35]);
    expect(p?.scope).toEqual({ mode: "multi_city", cities: ["sf", "nyc"] });
    expect(p?.maxMiles).toBe(10);
  });
});
