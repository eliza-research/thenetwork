import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-role-has-been-filled", () => {
  test("gig-role-has-been-filled", () => {
    expect(gigFilledTarget("Role has been filled")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
