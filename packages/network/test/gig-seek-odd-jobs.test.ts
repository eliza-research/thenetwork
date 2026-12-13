import { describe, expect, test } from "vitest";
import { parseNaturalGigIntent } from "../src/gigs.ts";

describe("natural gig seeking odd jobs", () => {
  test("odd jobs and extra shifts are seeking", () => {
    expect(parseNaturalGigIntent("looking for odd jobs")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("I want to pick up extra shifts")?.side).toBe("seeking");
    expect(parseNaturalGigIntent("looking for a photographer")).toBeUndefined();
  });
});
