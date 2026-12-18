import { describe, expect, test } from "vitest";
import { shapeDelta, shapeState } from "../src/shape.ts";
import type { ObsDelta, ObsState } from "../src/types.ts";

const game = {
  sparksLeft: 1, sparksPerDay: 1, strikes: 0, maxStrikes: 3, over: false,
  lensUsed: false, peeks: 0, engine: "engine-v1" as const, scores: [], missions: [],
  prompts: [{ id: "p1" }], controlled: ["mem_secret1"],
};

describe("counts view game state", () => {
  test("counts state and delta carry no controlled member ids", () => {
    const state = { members: [], opportunities: [], feed: [], game } as unknown as ObsState;
    expect(shapeState(state, "counts", false).game?.controlled).toEqual([]);
    expect(shapeState(state, "counts", false).game?.prompts).toEqual([]);

    const delta = { game } as unknown as ObsDelta;
    expect(shapeDelta(delta, "counts", false).game?.controlled).toEqual([]);
  });

  test("the full view keeps the controlled member ids", () => {
    const state = { members: [], opportunities: [], feed: [], game } as unknown as ObsState;
    expect(shapeState(state, "full", false).game?.controlled).toEqual(["mem_secret1"]);
  });
});
