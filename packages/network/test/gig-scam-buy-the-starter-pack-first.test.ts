import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-buy-the-starter-pack-first", () => {
  test("gig-scam-buy-the-starter-pack-first", () => {
    expect(detectGigScam("Buy the starter pack first")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
