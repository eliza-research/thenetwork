import { describe, expect, test } from "vitest";
import { parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig seeker work weekends", () => {
  test("available to work weekends is seeking", () => {
    expect(parseNaturalGigIntent("I'm available to work weekends")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("Available weekends for work")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("Looking for a gig")?.side).toBe("seeking");
  });
});
