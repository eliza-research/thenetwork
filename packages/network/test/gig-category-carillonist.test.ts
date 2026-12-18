import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a carillonist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a carillonist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 carillonists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a carillonist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a carillonistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a carillon in Brooklyn, $50/hr").category).toBeUndefined();
});
