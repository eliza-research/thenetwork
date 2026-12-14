import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-looking-for-cleaning-work", () => {
  test("gig-looking-for-cleaning-work", () => {
    expect(parseNaturalGigIntent("Looking for cleaning work")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("I need a side gig")?.side).toBe("seeking");
  });
});
