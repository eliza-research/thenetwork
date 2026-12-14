import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-send-a-deposit-first", () => {
  test("gig-scam-send-a-deposit-first", () => {
    expect(detectGigScam("Send a deposit first")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
