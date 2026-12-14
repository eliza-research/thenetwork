import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-need-a-gardener", () => {
  test("gig-need-a-gardener", () => {
    expect(isGigCommand("I need a gardener")).toBe(true);
    expect(isGigCommand("I need an assistant")).toBe(true);
  });
});
