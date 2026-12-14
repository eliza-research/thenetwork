import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-pay-for-the-training-kit", () => {
  test("gig-scam-pay-for-the-training-kit", () => {
    expect(detectGigScam("Pay for the training kit")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
