import { describe, expect, test } from "vitest";
import { slopMetrics } from "../src/apps/slop/metrics.ts";

describe("sim-slop-metrics-unknown-flows", () => {
  test("sim-slop-metrics-unknown-flows", () => {
    const res = { matcher: "x", world: { oracle: { byId: new Map() }, personas: [], weeks: 4, seed: 1 }, flows: [{ first: "a", partner: "b", harms: [], expected: { good: 1, second: 1 } }] } as never; const m = slopMetrics(res); expect(m.proposals).toBe(0); expect(m.expected.goodPerProposal).toBe(0);
    expect(m.members).toBe(0);
    expect(m.expected.goodPerMember).toBe(0); expect(m.expected.secondPerProposal).toBe(0);
  });
});
