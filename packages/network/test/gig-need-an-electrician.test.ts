import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-need-an-electrician", () => {
  test("gig-need-an-electrician", () => {
    expect(isGigCommand("I need an electrician")).toBe(true);
    expect(isGigCommand("I need an assistant")).toBe(true);
  });
});
