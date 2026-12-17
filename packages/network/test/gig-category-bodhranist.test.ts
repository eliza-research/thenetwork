import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a bodhranist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a bodhranist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 bodhranists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a bodhránist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 bodhránists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a bare bodhran or a bodhranist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a bodhran in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bodhrán in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bodhranistx in Brooklyn, $50/hr").category).toBeUndefined();
});
