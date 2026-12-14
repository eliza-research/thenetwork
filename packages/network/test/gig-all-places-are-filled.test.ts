import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-all-places-are-filled", () => {
  test("gig-all-places-are-filled", () => {
    expect(gigFilledTarget("All places are filled")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
