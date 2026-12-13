import { describe, expect, test } from "vitest";
import { parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig offerer i offer", () => {
  test("I offer a service is gig offering", () => {
    expect(parseNaturalGigIntent("I offer dog walking")?.side).toBe("offering");
    expect(parseNaturalGigIntent("I offer tutoring")?.side).toBe("offering");
    expect(parseNaturalGigIntent("Offering tutoring")?.side).toBe("offering");
  });
});
