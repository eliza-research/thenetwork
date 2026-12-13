import { describe, expect, test } from "vitest";
import { DEFAULT_JUDGE_CACHE_MAX_ENTRIES, JudgeCache } from "../src/judgeCommon.ts";

describe("JudgeCache non-finite bounds", () => {
  test("Infinity and NaN ttl never serve a cached verdict", () => {
    for (const ttl of [Infinity, NaN]) {
      const cache = new JudgeCache<string>(ttl);
      cache.set("k", "verdict", 1000);
      expect(cache.get("k", 1000)).toBeUndefined();
      expect(cache.get("k", Number.MAX_SAFE_INTEGER)).toBeUndefined();
    }
    const live = new JudgeCache<string>(60_000);
    live.set("k", "verdict", 1000);
    expect(live.get("k", 2000)).toBe("verdict");
  });

  test("a NaN or Infinity size falls back to the default cap", () => {
    for (const max of [NaN, Infinity]) {
      const cache = new JudgeCache<string>(60_000, max);
      expect(cache.maxEntries).toBe(DEFAULT_JUDGE_CACHE_MAX_ENTRIES);
      for (let i = 0; i < DEFAULT_JUDGE_CACHE_MAX_ENTRIES + 5; i++) cache.set(`k${i}`, "v", 1000);
      expect(cache.size).toBe(DEFAULT_JUDGE_CACHE_MAX_ENTRIES);
    }
  });
});
