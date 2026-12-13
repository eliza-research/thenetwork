import { describe, expect, test } from "vitest";
import { parseNaturalGigIntent } from "../src/gigs.ts";

describe("natural gig seeking extra cash", () => {
  test("extra-cash and side-work forms seek", () => {
    expect(parseNaturalGigIntent("I need extra cash this weekend")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("looking for side work")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("looking for a gig")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("hello there")).toBeUndefined();
  });
});
