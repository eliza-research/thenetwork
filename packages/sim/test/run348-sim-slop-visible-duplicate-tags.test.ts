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
});
