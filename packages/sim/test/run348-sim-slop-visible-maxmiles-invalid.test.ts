import { describe, expect, test } from "vitest";
import { visibleProfiles } from "../src/apps/slop/visible.ts";

describe("sim-slop-visible-maxmiles-invalid", () => {
  test("sim-slop-visible-maxmiles-invalid", () => {
    { const snap = (tag: string) => ({ now: 0, members: [{ id: "a", name: "A", age: 30, homeCity: "sf", state: "normal", prefs: { romanceOptIn: true } }], facets: [{ memberId: "a", kind: "fact", tags: [tag] }], presence: [] }) as never; expect(visibleProfiles(snap("slop:max_miles:soon")).get("a" as never)!.maxMiles).toBeUndefined(); expect(visibleProfiles(snap("slop:max_miles:-5")).get("a" as never)!.maxMiles).toBeUndefined(); }
    { const snap = (tag: string) => ({ now: 0, members: [{ id: "a", name: "A", age: 30, homeCity: "sf", state: "normal", prefs: { romanceOptIn: true } }], facets: [{ memberId: "a", kind: "fact", tags: [tag] }], presence: [] }) as never; expect(visibleProfiles(snap("slop:max_miles:10")).get("a" as never)!.maxMiles).toBe(10); }
  });
  test("run349 follow-up", () => {
    const snap = (tags: string[]) => ({ now: 0, members: [{ id: "a", name: "A", age: 30, homeCity: "sf", state: "normal", prefs: { romanceOptIn: true } }], facets: [{ memberId: "a", kind: "fact", tags }], presence: [] }) as never;
    expect(visibleProfiles(snap(["slop:max_miles:soon", "slop:max_miles:10"])).get("a" as never)!.maxMiles).toBe(10);
    expect(visibleProfiles(snap(["slop:max_miles:10", "slop:max_miles:99"])).get("a" as never)!.maxMiles).toBe(10);
    expect(visibleProfiles(snap(["slop:max_miles:0"])).get("a" as never)!.maxMiles).toBeUndefined();
    expect(visibleProfiles(snap(["slop:max_miles:0", "slop:max_miles:12"])).get("a" as never)!.maxMiles).toBe(12);
  });
});
