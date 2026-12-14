import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-all-roles-are-filled", () => {
  test("gig-all-roles-are-filled", () => {
    expect(gigFilledTarget("All roles are filled")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
