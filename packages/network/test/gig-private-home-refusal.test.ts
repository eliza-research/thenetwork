import { describe, expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

describe("gig private-home refusal", () => {
  test("a private-home refusal is not read as a private-home gig", () => {
    expect(parseGigPosting("need a photographer, not at my home, at a venue").privateHome).toBe(false);
    expect(parseGigPosting("need a DJ at the venue, not a private home").privateHome).toBe(false);
    expect(parseGigPosting("need a chef at venue").privateHome).toBe(false);
    expect(parseGigPosting("need a cleaner at my apartment").privateHome).toBe(true);
    expect(parseGigPosting("need an in-home massage").privateHome).toBe(true);
  });

  test("a public stop or a refusal cannot erase a separate home visit", () => {
    for (const where of ["start at the venue and finish at my house", "at my home, not at a venue",
      "not at my place but in a private home", "at a venue or at my apartment", "not at my house unless it rains"]) {
      expect(parseGigPosting("need a mover, " + where).privateHome, where).toBe(true);
    }
  });

  test("reads a refused list together and leaves tentative or refused venues unset", () => {
    for (const where of ["not in my house or at my apartment", "neither at my home nor in a private home",
      "no in-home visits", "my place isn't an option", "venue only"]) {
      expect(parseGigPosting("need a mover, " + where).privateHome, where).toBe(false);
    }
    for (const where of ["not at a venue", "maybe at the venue", "at a venue?", "not venue only", "in Brooklyn"]) {
      expect(parseGigPosting("need a mover, " + where).privateHome, where).toBeUndefined();
    }
  });
});
