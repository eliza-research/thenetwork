import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-all-shifts-are-filled", () => {
  test("gig-all-shifts-are-filled", () => {
    expect(gigFilledTarget("All shifts are filled")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
