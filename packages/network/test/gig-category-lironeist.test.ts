import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a lironeist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a lironeist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 lironeists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a lirone player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted, start, and refused lironeist roles behave like other gig roles", () => {
  expect(parseGigPosting("post a gig: need two lironeists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a lironeist for 2 slots")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a lironeist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no lironeists needed").category).toBeUndefined();
  expect(isGigCommand("need a lironeist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 lironeists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a lironeist?")).toBe(false);
  expect(isGigCommand("We don't need a lironeist in Brooklyn, $50/hr")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
