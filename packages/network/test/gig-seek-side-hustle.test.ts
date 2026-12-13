import { describe, expect, test } from "vitest";
import { parseNaturalGigIntent } from "../src/gigs.ts";

describe("parseNaturalGigIntent side hustle", () => {
  test("looking for work and side hustle read as seeking", () => {
    expect(parseNaturalGigIntent("looking for work this weekend")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("any side hustles?")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("looking for a gig")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("hello there")).toBeUndefined();
  });
});
