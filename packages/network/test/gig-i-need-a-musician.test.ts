import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-i-need-a-musician", () => {
  test("gig-i-need-a-musician", () => {
    expect(isGigCommand("I need a musician")).toBe(true);
    expect(isGigCommand("I need an assistant")).toBe(true);
  });
});
