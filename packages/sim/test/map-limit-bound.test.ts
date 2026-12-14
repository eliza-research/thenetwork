import { describe, expect, test } from "vitest";
import { mapLimit } from "../src/llmGenerator.ts";

describe("mapLimit concurrency bound", () => {
  test("zero, negative and non-finite limits still map every item", async () => {
    for (const limit of [0, -2, NaN]) {
      expect(await mapLimit([1, 2, 3], limit, async (x) => x * 2)).toEqual([2, 4, 6]);
    }
    expect(await mapLimit([1, 2], Infinity, async (x) => x + 1)).toEqual([2, 3]);
  });
  test("NaN and -Infinity run one worker at a time", async () => {
    for (const limit of [NaN, -Infinity]) {
      let inFlight = 0;
      let peak = 0;
      const out = await mapLimit([1, 2, 3], limit, async (x) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        inFlight -= 1;
        return x * 2;
      });
      expect(out).toEqual([2, 4, 6]);
      expect(peak).toBe(1);
    }
  });
  test("a fractional limit floors and order is kept", async () => {
    expect(await mapLimit([3, 1, 2], 1.9, async (x) => x * 10)).toEqual([30, 10, 20]);
    expect(await mapLimit([], 0, async (x: number) => x)).toEqual([]);
  });
});
