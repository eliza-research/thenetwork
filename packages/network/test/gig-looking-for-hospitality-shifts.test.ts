import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-looking-for-hospitality-shifts", () => {
  test("gig-looking-for-hospitality-shifts", () => {
    expect(parseNaturalGigIntent("Looking for hospitality shifts")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("I need a side gig")?.side).toBe("seeking");
  });
});
