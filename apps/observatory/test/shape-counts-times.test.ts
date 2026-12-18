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
  times: {
    m1: { offered: [{ key: "fri-19", label: "Fri 7pm", start: 1_700_003_600_000 }], picked: ["fri-19"] },
    m2: { offered: [{ key: "fri-19", label: "Fri 7pm", start: 1_700_003_600_000 }], picked: [] },
  },
  ...extra,
});

describe("countsOpp times stripping", () => {
  test("a counts-only role does not get per-member availability picks", () => {
    const shaped = countsOpp(opp());
    expect(shaped.times).toBeUndefined();
    expect(shaped.objective).toBe("");
    expect(shaped.explanations).toEqual({});
    expect(shaped.participants).toEqual(["m1", "m2"]);
  });

  test("times are stripped on the review path too", () => {
    const shaped = countsOpp(opp({
      review: { queuedAt: 1_700_000_000_000, deadline: 1_700_003_600_000, note: "staff note" },
    }));
    expect(shaped.times).toBeUndefined();
    expect(shaped.review?.note).toBeUndefined();
  });
});
