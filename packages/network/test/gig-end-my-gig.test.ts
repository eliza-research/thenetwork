import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-end-my-gig", () => {
  test("gig-end-my-gig", () => {
    expect(gigCloseTarget("End my gig")).toBe("");
    expect(gigCloseTarget("Close my gig")).toBe("");
  });
});
