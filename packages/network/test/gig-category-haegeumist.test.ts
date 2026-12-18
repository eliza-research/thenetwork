import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a haegeumist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a haegeumist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 haegeumists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a bare haegeum or a haegeumist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a haegeum in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a haegeumistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
