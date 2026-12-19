import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a slenthemist gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need a slenthemist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 slenthemists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a slenthemist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a slenthemistx in Brooklyn, $50/hr").category).toBeUndefined();
});
