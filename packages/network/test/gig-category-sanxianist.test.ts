import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a sanxianist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a sanxianist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 sanxianists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a bare sanxian or a sanxianist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a sanxian in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a sanxianistx in Brooklyn, $50/hr").category).toBeUndefined();
});
