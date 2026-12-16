import { describe, expect, test } from "vitest";
import { DEFAULT_MODEL } from "../../packages/core/src/llm.ts";
import { LAUNCH_CITIES } from "../../packages/core/src/types.ts";
import { readSignedVenueLiveReceipt } from "./signed-venue-receipt.ts";

const receipt = (liveRunFinishedAt: string) => ({
  signedBookingVerified: true,
  signedClearWinnerVerified: true,
  verifiedCities: [...LAUNCH_CITIES],
  providerStatuses: LAUNCH_CITIES.map(() => 200),
  provider: "surplus",
  model: DEFAULT_MODEL,
  requests: LAUNCH_CITIES.length,
  fallbacks: 0,
  promptTokens: 1,
  completionTokens: 1,
  costMicro: 0,
  liveRunFinishedAt,
});

describe("signed venue receipt timestamp", () => {
  test("accepts the ISO stamp the producer writes", () => {
    expect(readSignedVenueLiveReceipt(receipt("2026-12-16T09:00:00.000Z"))).toBeDefined();
    expect(readSignedVenueLiveReceipt(receipt("2026-12-16T09:00:00Z"))).toBeDefined();
  });

  test("refuses a bare year, a prose date, and a day that does not exist", () => {
    for (const stamp of ["2020", "Jan 1 2020", "2026-02-30T00:00:00Z", "2026-12-16", "2026-12-16T25:00:00Z"]) {
      expect(readSignedVenueLiveReceipt(receipt(stamp)), stamp).toBeUndefined();
    }
  });
});
