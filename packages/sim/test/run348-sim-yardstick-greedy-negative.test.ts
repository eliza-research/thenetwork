import { describe, expect, test } from "vitest";
import { marketMeasures } from "../src/apps/peon/yardstick.ts";

describe("sim-yardstick-greedy-negative", () => {
  test("sim-yardstick-greedy-negative", () => {
    { const market = { week: 1, pairs: [{ cand: "c1", job: "j1", value: -500, proposed: true }, { cand: "c1", job: "j2", value: 300, proposed: true }], room: new Map([["c1", 2], ["j1", 1], ["j2", 1]]), load: new Map() }; expect(marketMeasures([market as never]).greedyValue).toBe(300); }
    { const market = { week: 1, pairs: [{ cand: "c1", job: "j2", value: 300, proposed: true }], room: new Map([["c1", 2], ["j2", 1]]), load: new Map() }; const m = marketMeasures([market as never]); expect(m.greedyValue).toBe(300); expect(m.optimumValue).toBe(300); }
  });
  test("run350 follow-up", () => {
    const market = { week: 1, pairs: [{ cand: "c1", job: "j1", value: -500, proposed: true }], room: new Map([["c1", 2], ["j1", 1]]), load: new Map() };
    const m = marketMeasures([market as never]);
    expect(m.greedyValue).toBe(0);
    expect(m.candidateProposals).toEqual([1, 0, 0, 0, 0]);
    expect(m.candidatesUnserved).toBe(1);
  });
});

