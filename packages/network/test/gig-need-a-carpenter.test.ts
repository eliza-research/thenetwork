import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-need-a-carpenter", () => {
  test("gig-need-a-carpenter", () => {
    expect(isGigCommand("I need a carpenter")).toBe(true);
    expect(isGigCommand("I need an assistant")).toBe(true);
  });
});
