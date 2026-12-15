import { describe, expect, test } from "vitest";
import { learnedEdges } from "../src/store.ts";

describe("net-learned-edges-pipe-ids", () => {
  test("net-learned-edges-pipe-ids", () => {
    const state = { savedAt: 1000, interactions: [{ outcome: "completed", at: 900, participants: ["a|b", "c", "a", "b|c"] }], opps: [], feedback: [] } as never;
    expect(learnedEdges(state)).toHaveLength(12);
  });
});
