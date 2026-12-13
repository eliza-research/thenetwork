import { describe, expect, test } from "vitest";
import { parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig offerer walk dogs", () => {
  test("i walk dogs is offering", () => {
    expect(parseNaturalGigIntent("I walk dogs")?.side).toBe("offering");
    expect(parseNaturalGigIntent("Dog walker available")?.side).toBe("offering");
  });
});
