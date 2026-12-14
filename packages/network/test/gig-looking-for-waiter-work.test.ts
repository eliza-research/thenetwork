import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-looking-for-waiter-work", () => {
  test("gig-looking-for-waiter-work", () => {
    expect(parseNaturalGigIntent("Looking for waiter work")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("I need a side gig")?.side).toBe("seeking");
  });
});
