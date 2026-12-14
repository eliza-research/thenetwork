import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-buy-the-starter-kit-first", () => {
  test("gig-scam-buy-the-starter-kit-first", () => {
    expect(detectGigScam("Buy the starter kit first")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
