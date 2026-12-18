import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("an aulosist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need an aulosist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 aulosists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an aulos player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("an aulosist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need an aulosistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr").category).toBeUndefined();
});
