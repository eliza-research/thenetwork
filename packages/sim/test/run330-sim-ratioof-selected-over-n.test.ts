import { describe, expect, test } from "vitest";
import { ratioOf } from "../src/apps/peon/metrics.ts";

describe("sim-ratioof-selected-over-n", () => {
  test("sim-ratioof-selected-over-n", () => {
    expect(ratioOf({ a: { n: 40, selected: 80 }, b: { n: 40, selected: 20 } })).toBe(0.5); expect(ratioOf({ a: { n: 40, selected: -5 }, b: { n: 40, selected: 20 } })).toBe(0);
    expect(ratioOf({ a: { n: 40, selected: 32 }, b: { n: 40, selected: 16 } })).toBe(0.5); expect(Number.isNaN(ratioOf({ a: { n: 40, selected: 32 } }))).toBe(true);
  });
});
