import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-every-place-is-filled", () => {
  test("gig-every-place-is-filled", () => {
    expect(gigFilledTarget("Every place is filled")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
