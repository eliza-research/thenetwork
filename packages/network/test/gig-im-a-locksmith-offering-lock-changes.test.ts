import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-im-a-locksmith-offering-lock-changes", () => {
  test("gig-im-a-locksmith-offering-lock-changes", () => {
    expect(parseNaturalGigIntent("I'm a locksmith offering lock changes")?.side).toBe("offering");
    expect(parseNaturalGigIntent("I'm a cleaner offering cleaning services")?.side).toBe("offering");
  });
});
