import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-i-need-a-tailor", () => {
  test("gig-i-need-a-tailor", () => {
    expect(isGigCommand("I need a tailor")).toBe(true);
    expect(isGigCommand("I need an assistant")).toBe(true);
  });
});
