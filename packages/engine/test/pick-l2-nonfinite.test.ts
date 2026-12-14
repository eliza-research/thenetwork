import { describe, expect, test } from "vitest";
import { pickL2 } from "../src/packs/dating/clef-fit/fit.ts";

describe("pickL2 non-finite candidates", () => {
  test("a NaN, infinite or negative L2 in the tie band does not poison the pick", () => {
    expect(pickL2([{ l2: NaN, logLoss: 0.5 }, { l2: 0.01, logLoss: 0.50005 }])).toBe(0.01);
    expect(pickL2([{ l2: Infinity, logLoss: 0.5 }, { l2: 0.03, logLoss: 0.50005 }])).toBe(0.03);
    expect(pickL2([{ l2: -1, logLoss: 0.5 }, { l2: 0.001, logLoss: 0.50005 }])).toBe(0.001);
  });

  test("a minus-infinite loss is no signal and plain picks are unchanged", () => {
    expect(pickL2([{ l2: 0.3, logLoss: -Infinity }, { l2: 0.01, logLoss: 0.5 }])).toBe(0.01);
    expect(pickL2([{ l2: NaN, logLoss: 0.5 }])).toBe(0.01);
    expect(pickL2([{ l2: 0.01, logLoss: 0.5 }, { l2: 0.03, logLoss: 0.50005 }, { l2: 0.1, logLoss: 0.6 }])).toBe(0.03);
    expect(pickL2([])).toBe(0.01);
  });
});
