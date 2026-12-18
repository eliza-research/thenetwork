import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a jangguist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a jangguist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 jangguists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two jangguists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a bare janggu or a jangguist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a janggu in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a jangguistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
