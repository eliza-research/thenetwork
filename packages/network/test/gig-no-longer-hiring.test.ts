import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-no-longer-hiring", () => {
  test("gig-no-longer-hiring", () => {
    expect(gigFilledTarget("No longer hiring")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
