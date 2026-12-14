import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-looking-for-garden-work", () => {
  test("gig-looking-for-garden-work", () => {
    expect(parseNaturalGigIntent("Looking for garden work")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("I need a side gig")?.side).toBe("seeking");
  });
});
