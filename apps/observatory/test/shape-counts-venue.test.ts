import { describe, expect, test } from "vitest";
import { countsOpp } from "../src/shape.ts";
import type { ObsOpportunity } from "../src/types.ts";

const opp = (extra: Partial<ObsOpportunity> = {}): ObsOpportunity => ({
  id: "opp1", kind: "intro", source: "engine", generator: "friends", city: "nyc",
  objective: "Private member objective", score: 0.9,
  explanations: { m1: "Private explanation" }, exploration: false,
  participants: ["m1", "m2"], alternates: [], state: "PROPOSED",
  status: { m1: "pending", m2: "pending" }, enjoyment: {},
  createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000,
  meetingAt: 1_700_003_600_000,
  venue: { name: "Cafe", lat: 40.7128, lng: -74.006, arrivalLandmark: "By the front window bench" },
  backupVenue: { name: "Bar", lat: 40.72, lng: -74.01, arrivalLandmark: "Under the awning" },
  ...extra,
});

describe("countsOpp venue stripping", () => {
  test("a counts-only role does not get the exact meeting place", () => {
    const shaped = countsOpp(opp());
    expect(shaped.venue).toBeUndefined();
    expect(shaped.backupVenue).toBeUndefined();
    expect(shaped.objective).toBe("");
    expect(shaped.explanations).toEqual({});
    expect(shaped.city).toBe("nyc");
    expect(shaped.participants).toEqual(["m1", "m2"]);
  });

  test("the venue is stripped on the review path too", () => {
    const shaped = countsOpp(opp({
      review: { queuedAt: 1_700_000_000_000, deadline: 1_700_003_600_000, note: "staff note" },
    }));
    expect(shaped.venue).toBeUndefined();
    expect(shaped.backupVenue).toBeUndefined();
    expect(shaped.review?.note).toBeUndefined();
  });
});
