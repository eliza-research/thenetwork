import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a siterist gig reads as creative like a florist or magician gig", () => {
  expect(parseGigPosting("post a gig: need a siterist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 siterists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a siter player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need two siter players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a bare siter or a siterist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a siter in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a siteristx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for siterists in Brooklyn, $50/hr").category).toBe("tutoring");
});
