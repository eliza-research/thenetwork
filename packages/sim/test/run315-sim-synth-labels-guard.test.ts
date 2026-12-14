import { describe, expect, test } from "vitest";
import { synthLabels } from "../src/apps/slop/clefSynth.ts";

describe("sim-synth-labels-guard", () => {
  test("sim-synth-labels-guard", () => {
    expect(synthLabels(synth, { n: 5, dim: "overall", seed: 1, photos: ["only"] })).toEqual([]);
  });
});
