import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-i-need-a-mechanic", () => {
  test("gig-i-need-a-mechanic", () => {
    expect(isGigCommand("I need a mechanic")).toBe(true);
    expect(isGigCommand("I need an assistant")).toBe(true);
  });
});
