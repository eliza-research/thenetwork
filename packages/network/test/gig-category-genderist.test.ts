import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a genderist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a genderist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a gender player in Brooklyn, $50/hr").category).toBe("creative");
  const counted = parseGigPosting("post a gig: need 2 genderists in Brooklyn, $50/hr");
  expect(counted.category).toBe("creative");
  expect(counted.slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 gender players in Brooklyn, $50/hr").slots).toBe(2);
});

test("a gender lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a genderistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a gender in Brooklyn, $50/hr").category).toBeUndefined();
});
