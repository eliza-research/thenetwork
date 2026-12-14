import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-pay-for-the-background-check", () => {
  test("gig-scam-pay-for-the-background-check", () => {
    expect(detectGigScam("Pay for the background check")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
