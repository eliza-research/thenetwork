import { describe, expect, test } from "vitest";
import { isGigCommand } from "../src/gigs.ts";

describe("gig-maid-housekeeper-counted", () => {
  test("a maid / counted maids and housekeepers start gig intake like a cleaner", () => {
    expect(isGigCommand("I need a maid")).toBe(true);
    expect(isGigCommand("I need 2 maids in Brooklyn")).toBe(true);
    expect(isGigCommand("I need 2 housekeepers in Brooklyn")).toBe(true);
    // controls: already-recognised counted role, and question form stays out
    expect(isGigCommand("I need 2 cleaners in Brooklyn")).toBe(true);
    expect(isGigCommand("I need a maid?")).toBe(false);
  });
});
