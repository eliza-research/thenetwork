import { describe, expect, test } from "vitest";
import { mapLimit } from "../src/llmGenerator.ts";

describe("mapLimit concurrency bound", () => {
  test("zero, negative and non-finite limits still map every item", async () => {
    for (const limit of [0, -2, NaN]) {
      expect(await mapLimit([1, 2, 3], limit, async (x) => x * 2)).toEqual([2, 4, 6]);
    }
    expect(await mapLimit([1, 2], Infinity, async (x) => x + 1)).toEqual([2, 3]);
  });
  test("a fractional limit floors and order is kept", async () => {
    expect(await mapLimit([3, 1, 2], 1.9, async (x) => x * 10)).toEqual([30, 10, 20]);
    expect(await mapLimit([], 0, async (x: number) => x)).toEqual([]);
  });
});
