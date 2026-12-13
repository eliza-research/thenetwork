import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig filled is filled", () => {
  test("gig filled is filled", () => {
    expect(gigFilledTarget("The gig is filled")).toBe("");
    expect(gigFilledTarget("All spots are filled")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
