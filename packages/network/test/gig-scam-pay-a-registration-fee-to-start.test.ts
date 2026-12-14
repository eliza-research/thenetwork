import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-pay-a-registration-fee-to-start", () => {
  test("gig-scam-pay-a-registration-fee-to-start", () => {
    expect(detectGigScam("Pay a registration fee to start")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
