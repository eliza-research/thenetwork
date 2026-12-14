import { describe, expect, test } from "vitest";
import { JudgeCache } from "../src/judgeCommon.ts";

describe("judgecommon-cache-maxentries-nan", () => {
  test("judgecommon-cache-maxentries-nan", () => {
    const cache = new JudgeCache(60_000, Number.NaN);
    cache.set("k", { verdict: "yes" } as never, 0);
    expect(cache.size).toBe(0);
  });
});
