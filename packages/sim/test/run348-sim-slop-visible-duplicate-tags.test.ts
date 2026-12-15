import { describe, expect, test } from "vitest";
import { visibleProfiles } from "../src/apps/slop/visible.ts";

describe("sim-slop-visible-duplicate-tags", () => {
  test("sim-slop-visible-duplicate-tags", () => {
    { const snap = { now: 0, members: [{ id: "a", name: "A", age: 30, homeCity: "sf", state: "normal", prefs: { romanceOptIn: true } }], facets: [{ memberId: "a", kind: "fact", tags: ["romance:seeks:women", "romance:seeks:women", "slop:dealbreaker:smoker", "slop:dealbreaker:smoker", "slop:activity:coffee", "slop:activity:coffee"] }], presence: [] } as never; const v = visibleProfiles(snap).get("a" as never)!; expect(v.seeks).toEqual(["women"]); expect(v.dealbreakers).toEqual(["smoker"]); expect(v.activities).toEqual(["coffee"]); }
    { const snap = { now: 0, members: [{ id: "a", name: "A", age: 30, homeCity: "sf", state: "normal", prefs: { romanceOptIn: true } }], facets: [{ memberId: "a", kind: "fact", tags: ["romance:seeks:women", "romance:seeks:men"] }], presence: [] } as never; expect(visibleProfiles(snap).get("a" as never)!.seeks).toEqual(["women", "men"]); }
  });
  test("run349 follow-up", () => {
    const snap = { now: 0, members: [{ id: "a", name: "A", age: 30, homeCity: "sf", state: "normal", prefs: { romanceOptIn: true } }], facets: [{ memberId: "a", kind: "fact", tags: ["slop:free:weekend", "slop:free:weekend", "safety:verified", "safety:verified"] }, { memberId: "a", kind: "interest", scope: "shareable", tags: ["music"] }, { memberId: "a", kind: "interest", scope: "shareable", tags: ["music"] }], presence: [] } as never;
    const v = visibleProfiles(snap).get("a" as never)!;
    expect(v.usuallyFree).toEqual(["weekend"]);
    expect(v.safetySignals).toEqual(["safety:verified"]);
    expect(v.interests).toEqual(["music"]);
    expect(v.shareableInterests).toEqual(["music"]);
  });
  test("run350 follow-up", () => {
    const tags = ["slop:wants:adventurous=1", "slop:wants:intellectual=2", "slop:wants:artsy=3", "slop:wants:ambitious=4", "slop:wants:homebody=5", "slop:wants:artsy=3", "slop:self:adventurous=5", "slop:self:intellectual=4", "slop:self:artsy=3", "slop:self:ambitious=2", "slop:self:homebody=1", "slop:self:artsy=3"];
    const snap = { now: 0, members: [{ id: "a", name: "A", age: 30, homeCity: "sf", state: "normal", prefs: { romanceOptIn: true } }], facets: [{ memberId: "a", kind: "fact", tags }], presence: [] } as never;
    const v = visibleProfiles(snap).get("a" as never)!;
    expect(v.wantsTraits).toEqual([1, 2, 3, 4, 5]);
    expect(v.selfTraits).toEqual([5, 4, 3, 2, 1]);
  });
});

