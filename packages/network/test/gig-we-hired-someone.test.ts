import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-we-hired-someone", () => {
  test("gig-we-hired-someone", () => {
    expect(gigFilledTarget("We hired someone")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
