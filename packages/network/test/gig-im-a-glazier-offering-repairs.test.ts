import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-im-a-glazier-offering-repairs", () => {
  test("gig-im-a-glazier-offering-repairs", () => {
    expect(parseNaturalGigIntent("I'm a glazier offering repairs")?.side).toBe("offering");
    expect(parseNaturalGigIntent("I'm a cleaner offering cleaning services")?.side).toBe("offering");
  });
});
