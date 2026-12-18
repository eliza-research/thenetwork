import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a rebanaist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a rebanaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 rebanaists in Brooklyn, $50/hr"))
    .toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a rebanaist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a rebanaistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a rebana in Brooklyn, $50/hr").category).toBeUndefined();
});
