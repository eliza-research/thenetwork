import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a magadist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a magadist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 magadists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magadis player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a magadist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a magadistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr").category).toBeUndefined();
});
