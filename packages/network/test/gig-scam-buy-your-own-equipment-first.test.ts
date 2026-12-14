import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-buy-your-own-equipment-first", () => {
  test("gig-scam-buy-your-own-equipment-first", () => {
    expect(detectGigScam("Buy your own equipment first")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
