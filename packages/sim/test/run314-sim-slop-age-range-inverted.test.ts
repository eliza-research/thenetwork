import { describe, expect, test } from "vitest";
import { visibleProfiles } from "../src/apps/slop/visible.ts";

describe("sim-slop-age-range-inverted", () => {
  test("sim-slop-age-range-inverted", () => {
    const snap = (tag: string) => ({ now: 0, members: [{ id: "a", name: "A", age: 30, homeCity: "sf", state: "normal", prefs: { romanceOptIn: true } }], facets: [{ memberId: "a", kind: "fact", tags: [tag] }], presence: [] }) as never;
    expect(visibleProfiles(snap("romance:age:40-25")).get("a" as never)?.ageRange).toBeUndefined();
    expect(visibleProfiles(snap("romance:age:25-40")).get("a" as never)?.ageRange).toEqual([25, 40]);
  });
});
