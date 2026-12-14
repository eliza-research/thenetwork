import { describe, expect, test } from "vitest";
import { ratioOf } from "../src/apps/peon/metrics.ts";

describe("sim-ratioof-nan-minn", () => {
  test("sim-ratioof-nan-minn", () => {
    expect(ratioOf({ a: { n: 30, selected: 30 }, b: { n: 30, selected: 15 } }, Number.NaN)).toBe(0.5);
    expect(ratioOf({ a: { n: 30, selected: 30 }, b: { n: 30, selected: 15 } })).toBe(0.5);
  });
});
