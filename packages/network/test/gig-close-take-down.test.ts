import { describe, expect, test } from "vitest";
import { gigCloseTarget, isGigCommand } from "../src/gigs.ts";

describe("gig close take down", () => {
  test("take my gig down closes it", () => {
    expect(gigCloseTarget("take my gig down")).toBe("");
    expect(isGigCommand("take my gig down")).toBe(true);
    expect(gigCloseTarget("close my gig")).toBe("");
  });
});
