import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a gongist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a gongist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a gong player in Brooklyn, $50/hr").category).toBe("creative");
  const counted = parseGigPosting("post a gig: need 2 gongists in Brooklyn, $50/hr");
  expect(counted.category).toBe("creative");
  expect(counted.slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 gong players in Brooklyn, $50/hr").slots).toBe(2);
});

test("a gong lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a gongistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a gong in Brooklyn, $50/hr").category).toBeUndefined();
});
