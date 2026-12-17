import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a melodeonist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a melodeonist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 melodeonists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a bare melodeon or a melodeonist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a melodeon in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a melodeonistx in Brooklyn, $50/hr").category).toBeUndefined();
});
