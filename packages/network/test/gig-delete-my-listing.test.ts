import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-delete-my-listing", () => {
  test("gig-delete-my-listing", () => {
    expect(gigCloseTarget("Delete my listing")).toBe("");
    expect(gigCloseTarget("Close my gig")).toBe("");
  });
});
