import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-gift-card-payment-only", () => {
  test("gig-scam-gift-card-payment-only", () => {
    expect(detectGigScam("Gift card payment only")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
