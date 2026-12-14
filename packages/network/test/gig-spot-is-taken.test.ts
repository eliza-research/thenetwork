import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-spot-is-taken", () => {
  test("gig-spot-is-taken", () => {
    expect(gigFilledTarget("The spot is taken")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
