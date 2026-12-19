import { describe, expect, test } from "vitest";
import { marketMeasures } from "../src/apps/career/yardstick.ts";

const market = (pairs: { cand: string; job: string; value: number; proposed: boolean }[]) => ({
  week: 1,
  pairs,
  room: new Map([["a", 2], ["j", 2], ["k", 2]]),
  load: new Map(),
}) as never;

describe("marketMeasures optimum", () => {
  test("the same candidate/seat pair listed twice is chosen once", () => {
    const pair = { cand: "a", job: "j", value: 100, proposed: false };
    expect(marketMeasures([market([pair, { ...pair }])]).optimumValue).toBe(100);
  });

  test("distinct pairs still add up", () => {
    const measures = marketMeasures([market([
      { cand: "a", job: "j", value: 100, proposed: false },
      { cand: "a", job: "k", value: 50, proposed: false },
    ])]);
    expect(measures.optimumValue).toBe(150);
  });
});
