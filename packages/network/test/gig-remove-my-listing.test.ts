import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-remove-my-listing", () => {
  test("gig-remove-my-listing", () => {
    expect(gigCloseTarget("Remove my listing")).toBe("");
    expect(gigCloseTarget("Close my gig")).toBe("");
  });
});
