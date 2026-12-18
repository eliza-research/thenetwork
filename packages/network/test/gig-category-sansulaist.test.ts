import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a sansulaist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a sansulaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a sansula player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a sansula performer in Brooklyn, $50/hr").category).toBe("creative");
  const counted = parseGigPosting("post a gig: need 2 sansulaists in Brooklyn, $50/hr");
  expect(counted.category).toBe("creative");
  expect(counted.slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 sansula players in Brooklyn, $50/hr").slots).toBe(2);
});

test("a sansula lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a sansulaistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need sansula in Brooklyn, $50/hr").category).toBeUndefined();
});
