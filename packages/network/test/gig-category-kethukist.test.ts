import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a kethukist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a kethukist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a kethuk player in Brooklyn, $50/hr").category).toBe("creative");
  const counted = parseGigPosting("post a gig: need 2 kethukists in Brooklyn, $50/hr");
  expect(counted.category).toBe("creative");
  expect(counted.slots).toBe(2);
});

test("a bare kethuk or a kethukist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a kethuk in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a kethukistx in Brooklyn, $50/hr").category).toBeUndefined();
});
