import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-im-a-gardener-offering-garden-care", () => {
  test("gig-im-a-gardener-offering-garden-care", () => {
    expect(parseNaturalGigIntent("I'm a gardener offering garden care")?.side).toBe("offering");
    expect(parseNaturalGigIntent("I'm a cleaner offering cleaning services")?.side).toBe("offering");
  });
});
