import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-im-a-housekeeper-offering-cleaning", () => {
  test("gig-im-a-housekeeper-offering-cleaning", () => {
    expect(parseNaturalGigIntent("I'm a housekeeper offering cleaning")?.side).toBe("offering");
    expect(parseNaturalGigIntent("I'm a cleaner offering cleaning services")?.side).toBe("offering");
  });
});
