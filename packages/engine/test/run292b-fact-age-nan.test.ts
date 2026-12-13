import { describe, expect, test } from "vitest";
import { factAgeDays } from "../src/judgeCommon.ts";

describe("fact age non-finite", () => {
  test("NaN timestamps are unknown age", () => {
    const now = Date.UTC(2026, 0, 15);
    expect(factAgeDays({ provenance: "said", confidence: 1, observedAt: NaN }, now)).toBeUndefined();
    expect(factAgeDays({ provenance: "said", confidence: 1, observedAt: now - 86_400_000 }, now)).toBe(1);
    expect(factAgeDays({ provenance: "said", confidence: 1 }, now)).toBeUndefined();
  });
});
