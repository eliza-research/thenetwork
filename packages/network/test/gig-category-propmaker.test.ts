import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a propmaker gig reads as creative like a florist or tailor gig", () => {
  expect(parseGigPosting("post a gig: need a propmaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 propmakers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a prop maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a prop-maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a bare prop or a propmaker lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a prop in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a propmakerx in Brooklyn, $50/hr").category).toBeUndefined();
});
