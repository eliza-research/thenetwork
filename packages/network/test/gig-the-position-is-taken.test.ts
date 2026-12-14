import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-the-position-is-taken", () => {
  test("gig-the-position-is-taken", () => {
    expect(gigFilledTarget("The position is taken")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
