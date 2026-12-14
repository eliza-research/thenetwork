import { describe, expect, test } from "vitest";
import { parseNaturalGigIntent } from "../src/gigs.ts";

describe("parseNaturalGigIntent plain gigs and freelance work", () => {
  test("available for gigs offers like available for paid gigs", () => {
    expect(parseNaturalGigIntent("I'm available for paid gigs this weekend")?.side).toBe("offering");
    expect(parseNaturalGigIntent("I'm available for gigs this weekend")?.side).toBe("offering");
  });

  test("looking for freelance work seeks like looking for a freelance gig", () => {
    expect(parseNaturalGigIntent("I'm looking for a freelance gig")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("I'm looking for freelance work")?.side).toBe("seeking");
  });

  test("plain work seeking and a scam cue stay unread", () => {
    expect(parseNaturalGigIntent("I'm looking for work")).toBeUndefined();
    expect(parseNaturalGigIntent("available for gigs, whatsapp me to apply")).toBeUndefined();
  });
});
