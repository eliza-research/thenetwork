import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-looking-for-shop-work", () => {
  test("gig-looking-for-shop-work", () => {
    expect(parseNaturalGigIntent("Looking for shop work")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("I need a side gig")?.side).toBe("seeking");
  });
});
