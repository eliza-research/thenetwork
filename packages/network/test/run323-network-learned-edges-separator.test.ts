import { describe, expect, test } from "vitest";
import { learnedEdges } from "../src/store.ts";

describe("network-learned-edges-separator", () => {
  test("network-learned-edges-separator", () => {
    const state = { savedAt: 1000, opps: [], interactions: [{ id: "i1", outcome: "completed", participants: ["a|b", "c"], at: 1000 }, { id: "i2", outcome: "completed", participants: ["a", "b|c"], at: 1000 }], feedback: [], avoid: [] } as never; expect(learnedEdges(state)).toHaveLength(4);
    const state2 = { savedAt: 1000, opps: [], interactions: [{ id: "i1", outcome: "completed", participants: ["a", "b"], at: 1000 }], feedback: [], avoid: [] } as never; expect(learnedEdges(state2)).toHaveLength(2);
  });
});
