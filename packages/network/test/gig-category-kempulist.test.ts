import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a kempulist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a kempulist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 kempulists in Brooklyn, $50/hr"))
    .toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a kempulist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a kempulistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a kempul in Brooklyn, $50/hr").category).toBeUndefined();
});
