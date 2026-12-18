import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("an angklungist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need an angklungist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 angklungists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("an angklungist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need an angklungistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an angklung in Brooklyn, $50/hr").category).toBeUndefined();
});
