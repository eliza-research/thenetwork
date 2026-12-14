import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-pay-a-deposit-for-the-kit", () => {
  test("gig-scam-pay-a-deposit-for-the-kit", () => {
    expect(detectGigScam("Pay a deposit for the kit")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
