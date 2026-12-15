import { describe, expect, test } from "vitest";
import { synthLabels } from "../src/apps/slop/clefSynth.ts";

describe("sim-clef-labels-single-photo", () => {
  test("sim-clef-labels-single-photo", () => {
    { const s = { rows: new Map(), truth: new Map([["a", { face: 0 }]]), group: new Map(), train: ["a"], test: [] } as never; expect(synthLabels(s, { n: 5, dim: "face", seed: 1 })).toEqual([]); }
    { const s = { rows: new Map(), truth: new Map([["a", { face: 0 }], ["b", { face: 1 }]]), group: new Map(), train: ["a", "b"], test: [] } as never; expect(synthLabels(s, { n: 2, dim: "face", seed: 1 })).toHaveLength(2); }
  });
});
