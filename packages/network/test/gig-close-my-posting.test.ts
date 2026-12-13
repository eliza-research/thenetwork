import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-close-my-posting", () => {
  test("gig-close-my-posting", () => {
    expect(gigCloseTarget("Close my posting")).toBe("");
    expect(gigCloseTarget("Close my gig")).toBe("");
  });
});
