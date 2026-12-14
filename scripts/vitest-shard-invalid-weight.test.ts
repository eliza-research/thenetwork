import { describe, expect, test } from "vitest";
import { assignShards } from "./vitest-shard.ts";

describe("assignShards invalid weights", () => {
  test("a non-finite or negative weight is refused", () => {
    for (const weight of [Number.NaN, Number.POSITIVE_INFINITY, -5]) {
      expect(() => assignShards([{ file: "a.test.ts", weight }], 2)).toThrow(/weight/);
    }
  });

  test("ordinary weights still balance across shards", () => {
    const shards = assignShards([
      { file: "a.test.ts", weight: 10 }, { file: "b.test.ts", weight: 9 },
      { file: "c.test.ts", weight: 1 }, { file: "d.test.ts", weight: 0 },
    ], 2);
    expect(shards.flat().sort()).toEqual(["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts"]);
    expect(shards.map((s) => s.length).sort()).toEqual([2, 2]);
  });
});
