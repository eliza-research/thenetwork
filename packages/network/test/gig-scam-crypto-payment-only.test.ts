import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-crypto-payment-only", () => {
  test("gig-scam-crypto-payment-only", () => {
    expect(detectGigScam("Crypto payment only")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
