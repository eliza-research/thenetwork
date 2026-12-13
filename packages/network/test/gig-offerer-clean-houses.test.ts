import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig offerer clean houses", () => {
  test("gig offerer clean houses", () => {
    expect(parseNaturalGigIntent("I clean houses")?.side).toBe("offering");
    expect(parseNaturalGigIntent("I do yard work")?.side).toBe("offering");
    expect(parseNaturalGigIntent("Offering tutoring")?.side).toBe("offering");
  });
});
