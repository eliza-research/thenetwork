import { describe, expect, test } from "vitest";
import { visibleProfiles } from "../src/apps/friends/visible.ts";

describe("sim-friends-visible-energy-blank", () => {
  test("sim-friends-visible-energy-blank", () => {
    const snapshot = { now: 1000, members: [{ id: "m1", age: 30, homeCity: "nyc" }], facets: [{ memberId: "m1", kind: "trait", tags: ["friends:energy:"] }], presence: [], safetyHolds: [], feedback: [] } as never; expect(visibleProfiles(snapshot).get("m1" as never)!.energy).toBeUndefined();
    const snapshot2 = { now: 1000, members: [{ id: "m1", age: 30, homeCity: "nyc" }], facets: [{ memberId: "m1", kind: "trait", tags: ["friends:energy:high"] }], presence: [], safetyHolds: [], feedback: [] } as never; expect(visibleProfiles(snapshot2).get("m1" as never)!.energy).toBe("high");
  });
});
