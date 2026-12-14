import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-send-a-deposit-for-equipment", () => {
  test("gig-scam-send-a-deposit-for-equipment", () => {
    expect(detectGigScam("Send a deposit for equipment")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
