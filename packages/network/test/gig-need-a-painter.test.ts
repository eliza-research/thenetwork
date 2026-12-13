import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-need-a-painter", () => {
  test("gig-need-a-painter", () => {
    expect(isGigCommand("I need a painter")).toBe(true);
    expect(isGigCommand("I need an assistant")).toBe(true);
  });
});
