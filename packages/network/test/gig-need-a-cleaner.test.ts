import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand } from "../src/gigs.ts";

describe("gig-need-a-cleaner", () => {
  test("gig-need-a-cleaner", () => {
    expect(isGigCommand("I need a cleaner")).toBe(true);
    expect(isGigCommand("I need a plumber")).toBe(true);
    expect(isGigCommand("I need an assistant")).toBe(true);
  });
});
