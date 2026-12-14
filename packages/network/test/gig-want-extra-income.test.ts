import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-want-extra-income", () => {
  test("gig-want-extra-income", () => {
    expect(parseNaturalGigIntent("Want extra income")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("I need a side gig")?.side).toBe("seeking");
  });
});
