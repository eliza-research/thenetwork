import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a gondangist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a gondangist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 gondangists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two gondangists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a bare gondang or a gondangist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a gondang in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a gondangistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
