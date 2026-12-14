import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-pay-for-the-work-kit", () => {
  test("gig-scam-pay-for-the-work-kit", () => {
    expect(detectGigScam("Pay for the work kit")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
