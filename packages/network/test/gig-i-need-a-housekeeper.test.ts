import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-i-need-a-housekeeper", () => {
  test("gig-i-need-a-housekeeper", () => {
    expect(isGigCommand("I need a housekeeper")).toBe(true);
    expect(isGigCommand("I need an assistant")).toBe(true);
  });
});
