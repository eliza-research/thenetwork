import { describe, expect, test } from "vitest";
import { parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig seeker hours", () => {
  test("needing weekend/more hours is gig seeking", () => {
    expect(parseNaturalGigIntent("I need weekend hours")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("I want more hours")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("Looking for a gig")?.side).toBe("seeking");
  });
});
