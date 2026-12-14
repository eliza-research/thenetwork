import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-buy-equipment-upfront", () => {
  test("gig-scam-buy-equipment-upfront", () => {
    expect(detectGigScam("Buy equipment upfront")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
