import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a hydraulist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a hydraulist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 hydraulists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a hydraulis player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a hydraulist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a hydraulistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr").category).toBeUndefined();
});
