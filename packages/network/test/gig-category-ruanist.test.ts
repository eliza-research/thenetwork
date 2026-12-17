import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a ruanist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a ruanist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 ruanists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a bare ruan or a ruanist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a ruan in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a ruanistx in Brooklyn, $50/hr").category).toBeUndefined();
});
