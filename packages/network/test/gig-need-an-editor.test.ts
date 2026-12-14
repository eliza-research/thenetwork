import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-need-an-editor", () => {
  test("gig-need-an-editor", () => {
    expect(isGigCommand("I need an editor")).toBe(true);
    expect(isGigCommand("I need an assistant")).toBe(true);
  });
});
