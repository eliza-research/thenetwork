import { describe, expect, test } from "vitest";
import { assignShards } from "./vitest-shard.ts";

describe("assignShards duplicate entries", () => {
  test("the same file listed twice is assigned once", () => {
    const shards = assignShards([
      { file: "a.test.ts", weight: 5 },
      { file: "a.test.ts", weight: 5 },
      { file: "b.test.ts", weight: 1 },
    ], 2);
    expect(shards.flat().sort()).toEqual(["a.test.ts", "b.test.ts"]);
  });
});
