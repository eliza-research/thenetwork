import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-im-a-musician-offering-performances", () => {
  test("gig-im-a-musician-offering-performances", () => {
    expect(parseNaturalGigIntent("I'm a musician offering performances")?.side).toBe("offering");
    expect(parseNaturalGigIntent("I'm a cleaner offering cleaning services")?.side).toBe("offering");
  });
});
