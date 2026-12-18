import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a launeddaist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a launeddaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 launeddaists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a band in Brooklyn, $50/hr").category).toBe("creative");
});

test("a launeddaist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a launeddaistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a launedda in Brooklyn, $50/hr").category).toBeUndefined();
});
