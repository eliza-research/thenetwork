import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-pay-for-the-induction-course", () => {
  test("gig-scam-pay-for-the-induction-course", () => {
    expect(detectGigScam("Pay for the induction course")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
