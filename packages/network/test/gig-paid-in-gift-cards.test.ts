import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand } from "../src/gigs.ts";

describe("gig-paid-in-gift-cards", () => {
  test("gig-paid-in-gift-cards", () => {
    expect(detectGigScam("You will be paid in gift cards")).toBe(true);
    expect(detectGigScam("Buy gift cards first")).toBe(true);
  });
});
