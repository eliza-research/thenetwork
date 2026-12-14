import { describe, expect, test } from "vitest";
import { mapLimit } from "../src/llmGenerator.ts";

describe("sim-maplimit-invalid-limit", () => {
  test("sim-maplimit-invalid-limit", async () => {
    await expect(mapLimit([1, 2], 0, async x => x * 2)).resolves.toEqual([2, 4]);
    await expect(mapLimit([1, 2], Number.NaN, async x => x * 2)).resolves.toEqual([2, 4]);
    await expect(mapLimit([1, 2], 2, async x => x * 2)).resolves.toEqual([2, 4]);
  });
});
