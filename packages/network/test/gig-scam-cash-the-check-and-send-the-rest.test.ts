import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-cash-the-check-and-send-the-rest", () => {
  test("gig-scam-cash-the-check-and-send-the-rest", () => {
    expect(detectGigScam("Cash the check and send the rest")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
