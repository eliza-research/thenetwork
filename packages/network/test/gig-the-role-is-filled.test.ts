import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-the-role-is-filled", () => {
  test("gig-the-role-is-filled", () => {
    expect(gigFilledTarget("The role is filled")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
