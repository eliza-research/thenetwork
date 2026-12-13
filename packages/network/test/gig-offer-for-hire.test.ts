import { describe, expect, test } from "vitest";
import { parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig offering for hire", () => {
  test("for-hire phrasing is gig offering", () => {
    expect(parseNaturalGigIntent("I'm a photographer for hire")?.side).toBe("offering");
    expect(parseNaturalGigIntent("available for hire")?.side).toBe("offering");
    expect(parseNaturalGigIntent("I'm a photographer selling portraits")?.side).toBe("offering");
  });
});
