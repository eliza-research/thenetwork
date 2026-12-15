import { describe, expect, test } from "vitest";
import { countsOpp, shapeDelta } from "../src/shape.ts";
import type { ObsOpportunity } from "../src/types.ts";

const held = (exceptionReason: string): ObsOpportunity => ({
  id: "opp-held",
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
  state: "IN_REVIEW",
  status: { m1: "pending", m2: "pending" },
  enjoyment: {},
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  review: {
    queuedAt: 1_700_000_000_000,
    deadline: 1_700_003_600_000,
    judgeVerdict: "flag",
    exceptionReason,
  },
});

describe("counts-only review shaping", () => {
  test("the judge hold reason does not reach counts-only roles, but the held state does", () => {
    for (const reason of ["minor_concern", "unsafe_text", "exchange_scam_risk"]) {
      const shaped = countsOpp(held(reason));
      // Presence is what the counts panels use to tally held items; the reason
      // itself (e.g. that a minor is involved) is safety detail.
      expect(shaped.review?.exceptionReason).toBeTruthy();
      expect(shaped.review?.exceptionReason).not.toBe(reason);
      expect(JSON.stringify(shaped)).not.toContain(reason);
    }
  });

  test("a counts delta carries the same redaction as a snapshot", () => {
    const delta = shapeDelta(
      { version: 2, clock: { now: 0, start: 0, day: 0, playing: false, speed: 1, waitingForPlayer: false }, opportunities: [held("minor_concern")] },
      "counts",
      false,
    );
    expect(JSON.stringify(delta)).not.toContain("minor_concern");
    expect(delta.opportunities?.[0]?.review?.exceptionReason).toBeTruthy();
  });

  test("full roles keep the real hold reason", () => {
    const delta = shapeDelta(
      { version: 2, clock: { now: 0, start: 0, day: 0, playing: false, speed: 1, waitingForPlayer: false }, opportunities: [held("minor_concern")] },
      "full",
      false,
    );
    expect(delta.opportunities?.[0]?.review?.exceptionReason).toBe("minor_concern");
  });
});
