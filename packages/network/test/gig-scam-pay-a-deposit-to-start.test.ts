import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-pay-a-deposit-to-start", () => {
  test("gig-scam-pay-a-deposit-to-start", () => {
    expect(detectGigScam("Pay a deposit to start")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
