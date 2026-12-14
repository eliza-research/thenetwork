import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-im-a-baker-offering-cakes", () => {
  test("gig-im-a-baker-offering-cakes", () => {
    expect(parseNaturalGigIntent("I'm a baker offering cakes")?.side).toBe("offering");
    expect(parseNaturalGigIntent("I'm a cleaner offering cleaning services")?.side).toBe("offering");
  });
});
