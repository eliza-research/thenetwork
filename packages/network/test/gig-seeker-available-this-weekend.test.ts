import { describe, expect, test } from "vitest";
import { detectGigScam, gigFilledTarget, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig seeker available this weekend", () => {
  test("gig seeker available this weekend", () => {
    expect(parseNaturalGigIntent("I'm available this weekend")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("Free this weekend")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("Looking for a gig")?.side).toBe("seeking");
  });
});
