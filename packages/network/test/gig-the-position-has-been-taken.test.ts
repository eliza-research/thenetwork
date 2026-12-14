import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-the-position-has-been-taken", () => {
  test("gig-the-position-has-been-taken", () => {
    expect(gigFilledTarget("The position has been taken")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
