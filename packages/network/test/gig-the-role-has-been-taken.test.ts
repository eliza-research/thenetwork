import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-the-role-has-been-taken", () => {
  test("gig-the-role-has-been-taken", () => {
    expect(gigFilledTarget("The role has been taken")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
