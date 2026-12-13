import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig close withdraw", () => {
  test("gig close withdraw", () => {
    expect(isGigCommand("Withdraw my gig")).toBe(true);
    expect(gigCloseTarget("Withdraw my gig")).toBe("");
    expect(isGigCommand("Close my gig")).toBe(true);
  });
});
