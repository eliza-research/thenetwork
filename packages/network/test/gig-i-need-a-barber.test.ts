import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-i-need-a-barber", () => {
  test("gig-i-need-a-barber", () => {
    expect(isGigCommand("I need a barber")).toBe(true);
    expect(isGigCommand("I need an assistant")).toBe(true);
  });
});
