import { describe, expect, test } from "vitest";
import { visibleProfiles } from "../src/apps/friends/visible.ts";
import type { FriendsSnapshot } from "../src/apps/friends/snapshot.ts";

function profile(tags: string[]) {
  const snap = {
    now: 0,
    members: [{ id: "m1", age: 30, homeCity: "nyc" }],
    facets: [{ memberId: "m1", kind: "fact", tags }],
    presence: [], safetyHolds: [], feedback: [],
  } as unknown as FriendsSnapshot;
  return visibleProfiles(snap).get("m1");
}

describe("visible friends tolerance", () => {
  test("infinite or negative tolerance falls back to the default", () => {
    expect(profile(["friends:max_travel:Infinity"])?.tolerance).toBe(40);
    expect(profile(["friends:max_travel:-5"])?.tolerance).toBe(40);
  });
  test("valid tolerance parses and free slots canonicalize/dedupe", () => {
    const p = profile(["friends:max_travel:25", "friends:free:Mon_Eve", "friends:free:mon_eve"]);
    expect(p?.tolerance).toBe(25);
    expect(p?.free).toEqual(["mon_eve"]);
  });
});
