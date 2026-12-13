import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-need-a-dog-walker", () => {
  test("gig-need-a-dog-walker", () => {
    expect(isGigCommand("I need a dog walker")).toBe(true);
    expect(isGigCommand("I need an assistant")).toBe(true);
  });
});
