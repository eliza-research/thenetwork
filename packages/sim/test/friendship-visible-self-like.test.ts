import { describe, expect, test } from "vitest";
import { visibleProfiles } from "../src/apps/friendship/visible.ts";
import type { FriendshipSnapshot } from "../src/apps/friendship/snapshot.ts";

const snapshot = (feedback: unknown[]) => ({
  now: 0,
  members: [
    { id: "a", age: 30, homeCity: "nyc" },
    { id: "b", age: 31, homeCity: "nyc" },
  ],
  presence: [],
  facets: [],
  safetyHolds: [],
  feedback,
}) as unknown as FriendshipSnapshot;

describe("visibleProfiles liked count", () => {
  test("only other members' would-see-again answers count", () => {
    const profiles = visibleProfiles(snapshot([
      { id: "f1", from: "a", about: "a", at: 0, sentiment: "positive", wouldMeetAgain: true },
      { id: "f2", from: "b", about: "a", at: 0, sentiment: "positive", wouldMeetAgain: true },
      { id: "f3", from: "b", about: "a", at: 0, sentiment: "negative", wouldMeetAgain: false },
    ]));
    expect(profiles.get("a" as never)?.liked).toBe(1);
    expect(profiles.get("b" as never)?.liked).toBe(0);
  });
});
