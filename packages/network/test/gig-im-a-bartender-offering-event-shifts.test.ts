import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-im-a-bartender-offering-event-shifts", () => {
  test("gig-im-a-bartender-offering-event-shifts", () => {
    expect(parseNaturalGigIntent("I'm a bartender offering event shifts")?.side).toBe("offering");
    expect(parseNaturalGigIntent("I'm a cleaner offering cleaning services")?.side).toBe("offering");
  });
});
