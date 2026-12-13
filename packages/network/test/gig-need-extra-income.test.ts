import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-need-extra-income", () => {
  test("gig-need-extra-income", () => {
    expect(parseNaturalGigIntent("I need extra income")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("I need a side gig")?.side).toBe("seeking");
  });
});
