import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-need-a-chef", () => {
  test("gig-need-a-chef", () => {
    expect(isGigCommand("I need a chef")).toBe(true);
    expect(isGigCommand("I need an assistant")).toBe(true);
  });
});
