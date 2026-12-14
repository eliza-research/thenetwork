import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-i-need-a-florist", () => {
  test("gig-i-need-a-florist", () => {
    expect(isGigCommand("I need a florist")).toBe(true);
    expect(isGigCommand("I need an assistant")).toBe(true);
  });
});
