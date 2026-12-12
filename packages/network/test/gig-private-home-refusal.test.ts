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

  test("merging a refusal into a draft clears a previously set private-home flag", () => {
    const draft = { privateHome: true };
    const merged = { ...draft, ...parseGigPosting("need a photographer, not at my home, at a venue") };
    expect(merged.privateHome).toBe(false);
  });
});
