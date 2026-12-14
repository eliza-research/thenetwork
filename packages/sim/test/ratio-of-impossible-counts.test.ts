import { describe, expect, test } from "vitest";
import { ratioOf } from "../src/apps/peon/metrics.ts";

describe("ratioOf impossible group counts", () => {
  test("a group selected more often than it exists does not set the rate", () => {
    expect(ratioOf({ a: { n: 100, selected: 50 }, b: { n: 100, selected: 150 } }, 10)).toBeNaN();
    expect(ratioOf({ a: { n: 100, selected: 50 }, b: { n: 100, selected: -10 } }, 10)).toBeNaN();
  });

  test("valid groups still give the min over max rate", () => {
    expect(ratioOf({ a: { n: 100, selected: 50 }, b: { n: 100, selected: 100 } }, 10)).toBe(0.5);
    expect(ratioOf({ a: { n: 100, selected: 0 }, b: { n: 100, selected: 100 } }, 10)).toBe(0);
    expect(ratioOf({ a: { n: 5, selected: 5 }, b: { n: 100, selected: 100 } }, 10)).toBeNaN();
  });
});
