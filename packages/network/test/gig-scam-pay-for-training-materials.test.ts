import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-pay-for-training-materials", () => {
  test("gig-scam-pay-for-training-materials", () => {
    expect(detectGigScam("Pay for training materials")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
