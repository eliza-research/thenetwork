import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a daegeumist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a daegeumist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 daegeumists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two daegeumists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a counted daegeumist request starts a gig and a refused one does not supply the category", () => {
  expect(isGigCommand("need 2 daegeumists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a daegeumist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no daegeumists needed").category).toBeUndefined();
});

test("a bare daegeum or a daegeumist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a daegeum in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a daegeumistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
