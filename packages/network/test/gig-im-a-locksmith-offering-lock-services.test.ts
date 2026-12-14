import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-im-a-locksmith-offering-lock-services", () => {
  test("gig-im-a-locksmith-offering-lock-services", () => {
    expect(parseNaturalGigIntent("I'm a locksmith offering lock services")?.side).toBe("offering");
    expect(parseNaturalGigIntent("I'm a cleaner offering cleaning services")?.side).toBe("offering");
  });
});
