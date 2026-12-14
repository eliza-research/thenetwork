import { describe, expect, it } from "vitest";
import { seatFills } from "../src/packs/business/seats.ts";

describe("seatFills with two seats in one record", () => {
  it("observes the candidate against every seat, never against another seat", () => {
    const fills = seatFills({
      interactions: [],
      openOpportunities: [{ participants: ["job:p1", "gig:g1", "cand1"] } as never],
    });
    expect([...(fills.get("job:p1") ?? [])]).toEqual(["cand1"]);
    expect([...(fills.get("gig:g1") ?? [])]).toEqual(["cand1"]);
  });
  it("keeps a single-seat record as it was", () => {
    const fills = seatFills({
      interactions: [],
      openOpportunities: [{ participants: ["job:p1", "cand1", "cand2"] } as never],
    });
    expect([...(fills.get("job:p1") ?? [])].sort()).toEqual(["cand1", "cand2"]);
    expect(fills.size).toBe(1);
  });
});
