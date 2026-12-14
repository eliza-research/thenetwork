import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-need-a-server", () => {
  test("gig-need-a-server", () => {
    expect(isGigCommand("I need a server")).toBe(true);
    expect(isGigCommand("I need an assistant")).toBe(true);
  });
});
