import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-need-a-plumber", () => {
  test("gig-need-a-plumber", () => {
    expect(isGigCommand("I need a plumber")).toBe(true);
    expect(isGigCommand("I need an assistant")).toBe(true);
  });
});
