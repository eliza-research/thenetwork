import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a tifaist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a tifaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 tifaists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a tifaist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a tifaistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tifa in Brooklyn, $50/hr").category).toBeUndefined();
});
