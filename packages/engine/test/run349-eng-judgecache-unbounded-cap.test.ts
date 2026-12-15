import { describe, expect, test } from "vitest";
import { JudgeCache, DEFAULT_JUDGE_CACHE_MAX_ENTRIES } from "../src/judgeCommon.ts";

describe("eng-judgecache-unbounded-cap", () => {
  test("eng-judgecache-unbounded-cap", () => {
    const cache = new JudgeCache<string>(1000, Number.POSITIVE_INFINITY);
    expect(cache.maxEntries).toBe(DEFAULT_JUDGE_CACHE_MAX_ENTRIES);
    const small = new JudgeCache<string>(1000, 1);
    small.set("a", "A", 0); small.set("b", "B", 0);
    expect(small.get("a", 0)).toBeUndefined();
    expect(small.get("b", 0)).toBe("B");
  });
});
