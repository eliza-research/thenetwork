import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig seeker free weekends", () => {
  test("gig seeker free weekends", () => {
    expect(parseNaturalGigIntent("I'm free on weekends")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("Looking for weekend work")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("Looking for a gig")?.side).toBe("seeking");
  });
});
