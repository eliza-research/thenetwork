import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a psalteryist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a psalteryist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 psalteryists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a psaltery player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a psalteryist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a psalteryistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr").category).toBeUndefined();
});
