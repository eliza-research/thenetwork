import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a gotuvadyamist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a gotuvadyamist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 gotuvadyamists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a gotuvadyamist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a gotuvadyamistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr").category).toBeUndefined();
});
