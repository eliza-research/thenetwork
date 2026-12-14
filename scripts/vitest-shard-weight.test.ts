import { describe, expect, test } from "vitest";
import { assignShards, fileWeight } from "./vitest-shard.ts";

describe("vitest shard weights", () => {
  test("an unusable size or weight still balances as a real weight", () => {
    expect(fileWeight("packages/core/test/a.test.ts", Number.NaN)).toBe(1);
    expect(fileWeight("packages/core/test/a.test.ts", -5)).toBe(1);
    const shards = assignShards(
      [
        { file: "a.test.ts", weight: Number.NaN },
        { file: "b.test.ts", weight: 10 },
        { file: "c.test.ts", weight: -3 },
        { file: "d.test.ts", weight: 10 },
      ],
      2,
    );
    expect(shards.flat().sort()).toEqual(["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts"]);
    expect(shards.map((s) => s.length).sort()).toEqual([2, 2]);
  });

  test("ordinary sizes and weights keep their reading", () => {
    expect(fileWeight("packages/core/test/a.test.ts", 0)).toBe(1);
    expect(fileWeight("packages/core/test/a.test.ts", 60_000)).toBe(10);
    expect(fileWeight("packages/core/test/a.integration.test.ts", 0)).toBe(12);
    expect(assignShards([{ file: "a.test.ts", weight: 5 }], 1)).toEqual([["a.test.ts"]]);
  });
});
