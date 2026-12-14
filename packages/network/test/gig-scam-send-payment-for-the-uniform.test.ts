import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-send-payment-for-the-uniform", () => {
  test("gig-scam-send-payment-for-the-uniform", () => {
    expect(detectGigScam("Send payment for the uniform")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
