import { describe, expect, test } from "vitest";
import { estimateBlooioBlackoutCogsDeltaPerMau } from "../src/transport/router.ts";

describe("router-estimate-nan", () => {
  test("router-estimate-nan", () => {
    const r = estimateBlooioBlackoutCogsDeltaPerMau({ monthlyMessagesPerMau: Number.NaN });
    expect(Number.isFinite(r.blackoutDeltaPerMauUsd)).toBe(true);
    expect(r.withinTargetBudget).toBe(true);
  });
});
