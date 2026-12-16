import { describe, expect, test } from "vitest";
import { DEFAULT_MODEL } from "../../packages/core/src/llm.ts";
import { readSignedVenueLiveReceipt } from "./signed-venue-receipt.ts";

const receipt = {
  signedBookingVerified: true,
  signedClearWinnerVerified: true,
  verifiedCities: ["sf", "nyc", "la", "chicago", "miami"],
  providerStatuses: [200, 200, 200, 200, 200],
  provider: "surplus",
  model: DEFAULT_MODEL,
  requests: 5,
  fallbacks: 0,
  promptTokens: 1,
  completionTokens: 1,
  costMicro: 0,
  liveRunFinishedAt: "2026-12-16T09:00:00.000Z",
  sourceReceiptSha256: "abdf".repeat(16),
};

describe("signed venue receipt source hash", () => {
  test("an all-zero placeholder source hash is not a signed venue receipt", () => {
    expect(readSignedVenueLiveReceipt(receipt)).toEqual(receipt);
    expect(readSignedVenueLiveReceipt({ ...receipt, sourceReceiptSha256: "0".repeat(64) })).toBeUndefined();
  });
});
