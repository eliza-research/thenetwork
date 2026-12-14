import { describe, expect, test } from "vitest";
import { trackedGates } from "../src/apps/peon/gates.ts";

describe("sim-peon-tracked-gates-empty", () => {
  test("sim-peon-tracked-gates-empty", () => {
    expect(trackedGates([]).every(g => !g.pass)).toBe(true);
    const run = { hires: 1, interviews: 1, intros: 1, fillRate: 1, openings: 1, levels: { backedPairs: 1, gapOverOne: 0 }, dropped: {}, market: { greedyValue: 10, optimumValue: 10, optimumOnlySeats: 0, optimumOnlyCandidates: 0, overRoom: 0, candidateProposals: [0, 1, 0, 0, 0], candidatesAtCap: 0, candidatesUnserved: 0, seatsAtCap: 1, seatsUnserved: 0, seatWeeks: 1, popularProposalShare: 0.1, popularRoomShare: 0.1 } } as never; expect(trackedGates([run]).every(g => g.pass)).toBe(true);
  });
});
