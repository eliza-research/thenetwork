import { describe, expect, test } from "vitest";
import { factAgeDays } from "../src/judgeCommon.ts";

describe("eng-fact-age-nan", () => {
  test("eng-fact-age-nan", () => {
    expect(factAgeDays({ observedAt: Number.NaN } as never, 1000)).toBeUndefined(); expect(factAgeDays({ observedAt: 0 } as never, Number.NaN)).toBeUndefined();
    expect(factAgeDays({ observedAt: 0 } as never, 86_400_000)).toBe(1);
  });
});
