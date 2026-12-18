import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a kenongist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a kenongist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a kenong player in Brooklyn, $50/hr").category).toBe("creative");
  const counted = parseGigPosting("post a gig: need 2 kenongists in Brooklyn, $50/hr");
  expect(counted.category).toBe("creative");
  expect(counted.slots).toBe(2);
});

test("a bare kenong or a kenongist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a kenong in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a kenongistx in Brooklyn, $50/hr").category).toBeUndefined();
});
