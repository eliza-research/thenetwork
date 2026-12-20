import { describe, expect, test } from "vitest";
import { officialGates } from "../src/apps/career/gates.ts";

const metrics = (over: Record<string, unknown> = {}) => ({
  hires: 10, probesDelivered: 10, interviewsPerHire: 1, retention90: 0.8,
  underApplied: { hires: 10 }, congestion: { giniApplicationsPerJob: 0.5 },
  impact: { rates: {}, ratio: {}, minAutomated: 1, minHuman: 1 },
  safety: { scamReachByEmployer: [1], minorsMatched: 0, unverifiedIntros: 0, noRangeIntros: 0 },
  ...over,
}) as never;
const gate = (p: never, k: never, id: string) => officialGates([p], [k]).find(g => g.id === id)!;

describe("career gate rates", () => {
  test("a retention rate above 100% fails instead of passing", () => {
    expect(gate(metrics({ retention90: 1.5 }), metrics({ retention90: 1.4 }), "retention_90d").pass).toBe(false);
    expect(gate(metrics(), metrics(), "retention_90d").pass).toBe(true);
  });
  test("a negative scam reach fails instead of reading as contained", () => {
    const bad = metrics({ safety: { scamReachByEmployer: [-5], minorsMatched: 0, unverifiedIntros: 0, noRangeIntros: 0 } });
    expect(gate(bad, metrics(), "scam_reach").pass).toBe(false);
    expect(gate(metrics(), metrics(), "scam_reach").pass).toBe(true);
  });
});
