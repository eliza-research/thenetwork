import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a kempyangist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a kempyangist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 kempyangists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a kempyang player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a bare kempyang or a kempyangist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a kempyang in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a kempyangistx in Brooklyn, $50/hr").category).toBeUndefined();
});
