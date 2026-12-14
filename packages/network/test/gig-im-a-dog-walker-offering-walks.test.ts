import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-im-a-dog-walker-offering-walks", () => {
  test("gig-im-a-dog-walker-offering-walks", () => {
    expect(parseNaturalGigIntent("I'm a dog walker offering walks")?.side).toBe("offering");
    expect(parseNaturalGigIntent("I'm a cleaner offering cleaning services")?.side).toBe("offering");
  });
});
