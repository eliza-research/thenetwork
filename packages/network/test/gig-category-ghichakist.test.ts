import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a ghichakist gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need a ghichakist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 ghichakists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a ghichakist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a ghichakistx in Brooklyn, $50/hr").category).toBeUndefined();
});
