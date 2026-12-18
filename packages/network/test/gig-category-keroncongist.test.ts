import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a keroncongist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a keroncongist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 keroncongists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two keroncongists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a bare keroncong or a keroncongist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a keroncong in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a keroncongistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
