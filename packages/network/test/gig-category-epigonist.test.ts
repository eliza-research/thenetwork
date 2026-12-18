import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an epigonist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need an epigonist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 epigonists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an epigonion player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted, start, and refused epigonist roles behave like other gig roles", () => {
  expect(parseGigPosting("post a gig: need two epigonists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need an epigonist for 2 slots")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not an epigonist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no epigonists needed").category).toBeUndefined();
  expect(isGigCommand("need an epigonist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need an epigonion player in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 epigonists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an epigonist?")).toBe(false);
  expect(isGigCommand("We don't need an epigonist in Brooklyn, $50/hr")).toBe(false);
});

test("a bare epigonion or an epigonist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need an epigonion in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an epigonistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
