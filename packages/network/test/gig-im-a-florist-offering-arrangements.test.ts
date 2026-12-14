import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-im-a-florist-offering-arrangements", () => {
  test("gig-im-a-florist-offering-arrangements", () => {
    expect(parseNaturalGigIntent("I'm a florist offering arrangements")?.side).toBe("offering");
    expect(parseNaturalGigIntent("I'm a cleaner offering cleaning services")?.side).toBe("offering");
  });
});
