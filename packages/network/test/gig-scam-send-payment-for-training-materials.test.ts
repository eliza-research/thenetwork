import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-send-payment-for-training-materials", () => {
  test("gig-scam-send-payment-for-training-materials", () => {
    expect(detectGigScam("Send payment for training materials")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
