import { describe, expect, test } from "vitest";
import { visibleProfiles } from "../src/apps/friends/visible.ts";

const snapshot = (feedback: unknown[]) => ({
  now: 0,
  members: [{ id: "m1", age: 30, homeCity: "nyc" }],
  presence: [],
  facets: [],
  safetyHolds: [],
  feedback,
}) as never;
const like = (id: string, from: string, wouldMeetAgain = true) => ({
  id, from, about: "m1", at: 0, sentiment: "positive", wouldMeetAgain,
});

describe("visible profile liked count", () => {
  test("a repeated feedback record is counted once", () => {
    const profiles = visibleProfiles(snapshot([like("fb1", "m2"), like("fb1", "m2"), like("fb2", "m3")]));
    expect(profiles.get("m1" as never)?.liked).toBe(2);
  });
  test("distinct records count each and a repeated id keeps its first reading", () => {
    const profiles = visibleProfiles(snapshot([like("fb1", "m2", false), like("fb1", "m2"), like("fb2", "m2"), like("fb3", "m2")]));
    expect(profiles.get("m1" as never)?.liked).toBe(2);
  });
});
