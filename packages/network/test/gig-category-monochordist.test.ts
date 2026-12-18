import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a monochordist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a monochordist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 monochordists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a bare monochord or a monochordist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a monochord in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a monochordistx in Brooklyn, $50/hr").category).toBeUndefined();
});
