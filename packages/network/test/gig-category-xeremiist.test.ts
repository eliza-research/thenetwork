import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a xeremiist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a xeremiist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 xeremiists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a xeremiist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a xeremiistx in Brooklyn, $50/hr").category).toBeUndefined();
});
