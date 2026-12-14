import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-the-position-has-been-filled", () => {
  test("gig-the-position-has-been-filled", () => {
    expect(gigFilledTarget("The position has been filled")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
