import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a nablist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a nablist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 nablists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a nabla player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted, start, and refused nablist roles behave like other gig roles", () => {
  expect(parseGigPosting("post a gig: need two nablists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a nablist for 2 slots")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a nablist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no nablists needed").category).toBeUndefined();
  expect(isGigCommand("need a nablist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a nabla player in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 nablists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a nablist?")).toBe(false);
  expect(isGigCommand("We don't need a nablist in Brooklyn, $50/hr")).toBe(false);
});

test("a bare nabla or a nablist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a nabla in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a nablistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
