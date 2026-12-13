import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand } from "../src/gigs.ts";

describe("gig-position-filled", () => {
  test("gig-position-filled", () => {
    expect(gigFilledTarget("Position filled")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
