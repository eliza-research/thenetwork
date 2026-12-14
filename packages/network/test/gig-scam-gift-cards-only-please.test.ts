import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-gift-cards-only-please", () => {
  test("gig-scam-gift-cards-only-please", () => {
    expect(detectGigScam("Gift cards only please")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
