import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a demungist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a demungist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 demungists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a demung player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a demungist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a demungistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a demung in Brooklyn, $50/hr").category).toBeUndefined();
});
