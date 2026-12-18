import { describe, expect, test } from "vitest";
import { mapLimit } from "../src/llmGenerator.ts";

describe("mapLimit concurrency limit", () => {
  test("a zero, negative or non-finite limit still processes every item", async () => {
    for (const limit of [0, -2, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(mapLimit([1, 2, 3], limit, async x => x * 2)).resolves.toEqual([2, 4, 6]);
    }
  });

  test("a fractional limit runs whole workers", async () => {
    await expect(mapLimit([1, 2, 3], 1.9, async x => x + 1)).resolves.toEqual([2, 3, 4]);
  });
});
