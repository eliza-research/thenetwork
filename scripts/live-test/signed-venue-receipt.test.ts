import { expect, test } from "vitest";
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

test("a signed venue receipt finished in the future is not evidence yet", () => {
  const now = Date.parse("2026-12-17T00:00:00.000Z");
  expect(readSignedVenueLiveReceipt(receipt("2026-12-18T00:00:00.000Z"), now)).toBeUndefined();
  expect(readSignedVenueLiveReceipt(receipt("2026-12-17T00:00:00.000Z"), now)?.liveRunFinishedAt)
    .toBe("2026-12-17T00:00:00.000Z");
});
