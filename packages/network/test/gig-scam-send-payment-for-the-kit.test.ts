import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-send-payment-for-the-kit", () => {
  test("gig-scam-send-payment-for-the-kit", () => {
    expect(detectGigScam("Send payment for the kit")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
