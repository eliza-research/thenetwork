import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-all-spots-are-filled", () => {
  test("gig-all-spots-are-filled", () => {
    expect(gigFilledTarget("All spots are filled")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
