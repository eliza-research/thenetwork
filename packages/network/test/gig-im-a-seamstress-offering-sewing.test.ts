import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-im-a-seamstress-offering-sewing", () => {
  test("gig-im-a-seamstress-offering-sewing", () => {
    expect(parseNaturalGigIntent("I'm a seamstress offering sewing")?.side).toBe("offering");
    expect(parseNaturalGigIntent("I'm a cleaner offering cleaning services")?.side).toBe("offering");
  });
});
