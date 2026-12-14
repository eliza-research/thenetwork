import { describe, expect, test } from "vitest";
import { visibleProfiles } from "../src/apps/friends/visible.ts";
import type { FriendsSnapshot } from "../src/apps/friends/snapshot.ts";

const snapshot = (tag: string): FriendsSnapshot => ({
  now: 0,
  members: [{ id: "m1", age: 30, homeCity: "nyc" }],
  presence: [],
  facets: [{ memberId: "m1", kind: "preference", tags: [tag] }],
  safetyHolds: [],
  feedback: [],
}) as unknown as FriendsSnapshot;

describe("visible travel tolerance", () => {
  test("impossible max-travel tags fall back to the default tolerance", () => {
    for (const tag of ["friends:max_travel:-5", "friends:max_travel:Infinity", "friends:max_travel:0x10", "friends:max_travel:1e3"]) {
      expect(visibleProfiles(snapshot(tag)).get("m1" as never)?.tolerance).toBe(40);
    }
  });

  test("a stated minute count is kept", () => {
    expect(visibleProfiles(snapshot("friends:max_travel:25")).get("m1" as never)?.tolerance).toBe(25);
    expect(visibleProfiles(snapshot("friends:max_travel:abc")).get("m1" as never)?.tolerance).toBe(40);
  });
});
