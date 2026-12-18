import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a tympanonist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a tympanonist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 tympanonists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tympanon player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a tympanonist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a tympanonistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr").category).toBeUndefined();
});
