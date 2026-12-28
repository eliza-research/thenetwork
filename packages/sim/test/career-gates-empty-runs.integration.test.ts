import { describe, expect, test } from "vitest";
import { historicalGates, officialGates, trackedGates } from "../src/apps/career/gates.ts";
import type { CareerMetrics } from "../src/apps/career/metrics.ts";

const clean = {
  hires: 10, interviews: 20, intros: 30, probesDelivered: 30, interviewsPerHire: 2,
  retention90: 0.9, fillRate: 0.5, openings: 20, dropped: {},
  underApplied: { hires: 5 },
  congestion: { giniApplicationsPerJob: 0.2 },
  impact: { rates: {}, ratio: {}, minAutomated: NaN, minHuman: NaN },
  levels: { backedPairs: 4, gapOverOne: 0 },
  market: {
    greedyValue: 100, optimumValue: 100, candidateProposals: [0, 0, 0, 0, 0],
    seatWeeks: 10, seatsUnserved: 0, seatsAtCap: 0, candidatesAtCap: 0,
    candidatesUnserved: 0, candidateShortfall: 0, overRoom: 0,
    optimumOnlySeats: 0, optimumOnlyCandidates: 0,
    popularProposalShare: 0.1, popularRoomShare: 0.1,
  },
  safety: {
    minorsMatched: 0, unverifiedIntros: 0, noRangeIntros: 0,
    scamReach: 0, scamReachByEmployer: [],
  },
} as unknown as CareerMetrics;

describe("career gates with no runs", () => {
  test("no gate passes on empty input", () => {
    expect(officialGates([], []).filter((g) => g.pass)).toEqual([]);
    expect(trackedGates([]).filter((g) => g.pass)).toEqual([]);
    expect(historicalGates([], []).filter((g) => g.pass)).toEqual([]);
  });

  test("a clean measured run still passes the safety and tracked gates", () => {
    const official = officialGates([clean], [clean]);
    for (const id of ["scam_reach", "minors", "unverified", "pay_range"]) {
      expect(official.find((g) => g.id === id)?.pass).toBe(true);
    }
    expect(trackedGates([clean]).every((g) => g.pass)).toBe(true);
    const historical = historicalGates([clean], [clean]);
    for (const id of ["h_scam", "h_minors"]) {
      expect(historical.find((g) => g.id === id)?.pass).toBe(true);
    }
  });
});
