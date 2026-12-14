import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-this-position-is-filled", () => {
  test("gig-this-position-is-filled", () => {
    expect(gigFilledTarget("This position is filled")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
