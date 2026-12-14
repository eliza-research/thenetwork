import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-pay-for-the-onboarding-course", () => {
  test("gig-scam-pay-for-the-onboarding-course", () => {
    expect(detectGigScam("Pay for the onboarding course")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
