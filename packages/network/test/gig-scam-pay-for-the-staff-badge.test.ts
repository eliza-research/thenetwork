import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-pay-for-the-staff-badge", () => {
  test("gig-scam-pay-for-the-staff-badge", () => {
    expect(detectGigScam("Pay for the staff badge")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
