import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-want-temporary-work", () => {
  test("gig-want-temporary-work", () => {
    expect(parseNaturalGigIntent("Want temporary work")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("I need a side gig")?.side).toBe("seeking");
  });
});
