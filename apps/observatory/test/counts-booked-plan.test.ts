import { expect, test } from "vitest";
import { countsOpp } from "../src/shape.ts";
import type { ObsOpportunity } from "../src/types.ts";

const opp = (over: Partial<ObsOpportunity> = {}): ObsOpportunity => ({
  id: "opp-booked-check",
  kind: "intro",
  source: "engine",
  generator: "friends",
  city: "nyc",
  objective: "Private member objective",
  score: 0.9,
  explanations: { m1: "Private explanation" },
  exploration: false,
  participants: ["m1", "m2"],
  alternates: [],
  state: "PROPOSED",
  status: { m1: "confirmed", m2: "confirmed" },
  enjoyment: {},
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  booked: {
    at: 1_700_086_400_000,
    optOutHours: 12,
    told: { m1: 1_700_000_100_000, m2: 1_700_000_200_000 },
    cancelled: { m2: { at: 1_700_003_600_000, told: false } },
  },
  ...over,
});

test("countsOpp keeps the booked window but not who was told or who called it off", () => {
  const shaped = countsOpp(opp());
  expect(shaped.booked).toEqual({ at: 1_700_086_400_000, optOutHours: 12, told: {}, cancelled: {} });
});

test("countsOpp strips the booked per-member maps alongside a review too", () => {
  const shaped = countsOpp(opp({
    review: { queuedAt: 1_700_000_000_000, deadline: 1_700_003_600_000, note: "Sensitive staff note" },
  }));
  expect(shaped.booked?.told).toEqual({});
  expect(shaped.booked?.cancelled).toEqual({});
  expect(shaped.review?.note).toBeUndefined();
});

test("countsOpp leaves an opportunity with no booked plan without one", () => {
  const shaped = countsOpp(opp({ booked: undefined }));
  expect(shaped.booked).toBeUndefined();
});
