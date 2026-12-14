import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-take-down-my-posting", () => {
  test("gig-take-down-my-posting", () => {
    expect(gigCloseTarget("Take down my posting")).toBe("");
    expect(gigCloseTarget("Close my gig")).toBe("");
  });
});
