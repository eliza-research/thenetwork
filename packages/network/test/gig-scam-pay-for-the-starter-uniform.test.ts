import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-pay-for-the-starter-uniform", () => {
  test("gig-scam-pay-for-the-starter-uniform", () => {
    expect(detectGigScam("Pay for the starter uniform")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
