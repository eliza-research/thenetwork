import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-pay-an-application-fee-to-start", () => {
  test("gig-scam-pay-an-application-fee-to-start", () => {
    expect(detectGigScam("Pay an application fee to start")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
