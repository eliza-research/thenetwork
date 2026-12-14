import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-i-need-a-locksmith", () => {
  test("gig-i-need-a-locksmith", () => {
    expect(isGigCommand("I need a locksmith")).toBe(true);
    expect(isGigCommand("I need an assistant")).toBe(true);
  });
});
