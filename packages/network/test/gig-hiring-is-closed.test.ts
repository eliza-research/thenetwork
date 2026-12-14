import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-hiring-is-closed", () => {
  test("gig-hiring-is-closed", () => {
    expect(gigFilledTarget("Hiring is closed")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
