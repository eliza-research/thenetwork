import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a syrinxist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a syrinxist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 syrinxists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a panpipe player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a syrinxist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a syrinxistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr").category).toBeUndefined();
});
