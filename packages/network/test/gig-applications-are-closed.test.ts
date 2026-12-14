import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-applications-are-closed", () => {
  test("gig-applications-are-closed", () => {
    expect(gigFilledTarget("Applications are closed")).toBe("");
    expect(gigFilledTarget("Filled it")).toBe("");
  });
});
