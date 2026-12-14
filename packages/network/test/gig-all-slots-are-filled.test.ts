import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-all-slots-are-filled", () => {
  test("gig-all-slots-are-filled", () => {
    expect(gigFilledTarget("All slots are filled")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
