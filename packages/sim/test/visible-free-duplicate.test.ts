import { describe, expect, it } from "vitest";
import { visibleProfiles } from "../src/apps/friends/visible.ts";

const snapshot = (tags: string[]) => ({
  now: 0,
  members: [{ id: "m1", age: 30, homeCity: "nyc" }],
  presence: [],
  safetyHolds: [],
  feedback: [],
  facets: [{ memberId: "m1", kind: "availability", tags }],
}) as never;

describe("visibleProfiles free slots", () => {
  it("lists a repeated free slot once", () => {
    const v = visibleProfiles(snapshot(["friends:free:mon_eve", "friends:free:mon_eve", "friends:free:sat_am"])).get("m1" as never)!;
    expect(v.free).toEqual(["mon_eve", "sat_am"]);
  });
  it("keeps distinct slots and drops unknown ones", () => {
    const v = visibleProfiles(snapshot(["friends:free:tue_eve", "friends:free:nope", "friends:free:tue_eve"])).get("m1" as never)!;
    expect(v.free).toEqual(["tue_eve"]);
  });
});
