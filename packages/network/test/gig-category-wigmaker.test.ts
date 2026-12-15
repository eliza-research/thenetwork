import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a wigmaker gig reads as creative like a stylist or floral gig", () => {
  expect(parseGigPosting("post a gig: need a wigmaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 wigmakers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a stylist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a bare wig or a wigmaker lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a wig in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a wigmakerx in Brooklyn, $50/hr").category).toBeUndefined();
});
