import { describe, expect, test } from "vitest";
import { parseNaturalGigIntent } from "../src/gigs.ts";

describe("natural gig looking for shifts", () => {
  test("looking for shifts and picking up shifts are seeking", () => {
    expect(parseNaturalGigIntent("I'm looking for shifts this weekend")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("Picking up shifts wherever I can")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("I'm looking for a gig")?.side).toBe("seeking");
  });
});
