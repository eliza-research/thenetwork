import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-pay-for-your-badge", () => {
  test("gig-scam-pay-for-your-badge", () => {
    expect(detectGigScam("Pay for your badge")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
