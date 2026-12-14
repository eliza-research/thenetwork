import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-im-a-makeup-artist-offering-makeovers", () => {
  test("gig-im-a-makeup-artist-offering-makeovers", () => {
    expect(parseNaturalGigIntent("I'm a makeup artist offering makeovers")?.side).toBe("offering");
    expect(parseNaturalGigIntent("I'm a cleaner offering cleaning services")?.side).toBe("offering");
  });
});
