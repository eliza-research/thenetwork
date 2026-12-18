import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a bedugist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a bedugist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 bedugists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 bedugists in Brooklyn, $50/hr").slots).toBe(2);
});

test("a bare bedug or a bedugist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a bedug in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bedugistx in Brooklyn, $50/hr").category).toBeUndefined();
});
