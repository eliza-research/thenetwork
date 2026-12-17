import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("an aulist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need an aulist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 aulists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an aulos player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("an aulist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need an aulistx in Brooklyn, $50/hr").category).toBeUndefined();
});
