import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-buy-your-work-boots-first", () => {
  test("gig-scam-buy-your-work-boots-first", () => {
    expect(detectGigScam("Buy your work boots first")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
