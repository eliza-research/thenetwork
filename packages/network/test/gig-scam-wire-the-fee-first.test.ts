import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-wire-the-fee-first", () => {
  test("gig-scam-wire-the-fee-first", () => {
    expect(detectGigScam("Wire the fee first")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
