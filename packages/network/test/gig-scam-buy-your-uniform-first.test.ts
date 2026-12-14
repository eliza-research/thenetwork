import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-buy-your-uniform-first", () => {
  test("gig-scam-buy-your-uniform-first", () => {
    expect(detectGigScam("Buy your uniform first")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
