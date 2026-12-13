import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-all-spots-filled", () => {
  test("gig-all-spots-filled", () => {
    expect(gigFilledTarget("All spots are filled")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
