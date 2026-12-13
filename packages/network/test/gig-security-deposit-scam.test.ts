import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-security-deposit-scam", () => {
  test("gig-security-deposit-scam", () => {
    expect(detectGigScam("Send a security deposit first")).toBe(true);
    expect(detectGigScam("Pay an upfront fee")).toBe(true);
  });
});
