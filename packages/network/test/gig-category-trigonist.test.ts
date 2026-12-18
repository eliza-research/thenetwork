import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a trigonist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a trigonist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 trigonists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a trigon player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a trigonist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a trigonistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr").category).toBeUndefined();
});
