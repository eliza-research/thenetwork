import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-purchase-gift-cards-to-begin", () => {
  test("gig-scam-purchase-gift-cards-to-begin", () => {
    expect(detectGigScam("Purchase gift cards to begin")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
