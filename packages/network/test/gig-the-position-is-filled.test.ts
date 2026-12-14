import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-the-position-is-filled", () => {
  test("gig-the-position-is-filled", () => {
    expect(gigFilledTarget("The position is filled")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
