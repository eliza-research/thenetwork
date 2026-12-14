import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-this-role-is-filled", () => {
  test("gig-this-role-is-filled", () => {
    expect(gigFilledTarget("This role is filled")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
