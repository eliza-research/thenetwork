import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-i-need-a-stylist", () => {
  test("gig-i-need-a-stylist", () => {
    expect(isGigCommand("I need a stylist")).toBe(true);
    expect(isGigCommand("I need an assistant")).toBe(true);
  });
});
