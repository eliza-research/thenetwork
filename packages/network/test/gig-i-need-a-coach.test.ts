import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-i-need-a-coach", () => {
  test("gig-i-need-a-coach", () => {
    expect(isGigCommand("I need a coach")).toBe(true);
    expect(isGigCommand("I need an assistant")).toBe(true);
  });
});
