import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a sulingist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a sulingist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 sulingists in Brooklyn, $50/hr"))
    .toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a sulingist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a sulingistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a suling in Brooklyn, $50/hr").category).toBeUndefined();
});
