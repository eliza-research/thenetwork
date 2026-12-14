import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-the-vacancy-has-been-filled", () => {
  test("gig-the-vacancy-has-been-filled", () => {
    expect(gigFilledTarget("The vacancy has been filled")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
