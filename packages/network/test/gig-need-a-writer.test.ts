import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-need-a-writer", () => {
  test("gig-need-a-writer", () => {
    expect(isGigCommand("I need a writer")).toBe(true);
    expect(isGigCommand("I need an assistant")).toBe(true);
  });
});
