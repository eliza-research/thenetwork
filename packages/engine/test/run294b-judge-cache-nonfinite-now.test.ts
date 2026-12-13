import { describe, expect, test } from "vitest";
import { JudgeCache } from "../src/judgeCommon.ts";

describe("JudgeCache non-finite now", () => {
  test("an Infinity or NaN timestamp stores nothing and serves nothing", () => {
    const cache = new JudgeCache<string>(60_000);
    cache.set("k", "pinned", Infinity);
    expect(cache.get("k", 1000)).toBeUndefined();
    expect(cache.size).toBe(0);
    cache.set("k", "pinned", NaN);
    expect(cache.size).toBe(0);
    cache.set("k", "verdict", 1000);
    expect(cache.get("k", NaN)).toBeUndefined();
    expect(cache.get("k", Infinity)).toBeUndefined();
    expect(cache.get("k", 2000)).toBe("verdict");
  });
});
