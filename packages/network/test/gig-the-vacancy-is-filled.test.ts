import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-the-vacancy-is-filled", () => {
  test("gig-the-vacancy-is-filled", () => {
    expect(gigFilledTarget("The vacancy is filled")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
