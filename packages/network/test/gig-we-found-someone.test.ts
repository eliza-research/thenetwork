import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-we-found-someone", () => {
  test("gig-we-found-someone", () => {
    expect(gigFilledTarget("We found someone")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
