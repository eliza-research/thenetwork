import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-purchase-the-training-pack", () => {
  test("gig-scam-purchase-the-training-pack", () => {
    expect(detectGigScam("Purchase the training pack")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
