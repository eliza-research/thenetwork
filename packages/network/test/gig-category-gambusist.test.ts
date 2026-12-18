import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a gambusist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a gambusist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 gambusists in Brooklyn, $50/hr"))
    .toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a gambusist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a gambusistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a gambus in Brooklyn, $50/hr").category).toBeUndefined();
});
