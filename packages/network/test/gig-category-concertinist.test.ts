import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a concertinist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a concertinist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 concertinists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted and singular concertinist requests start a gig with slots", () => {
  expect(isGigCommand("need a concertinist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 concertinists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two concertinists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 concertinists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two concertinists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(isGigCommand("Need a concertinist?")).toBe(false);
});

test("a refused concertinist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a concertinist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no concertinists needed").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a bookseller, $50/hr").category).toBeUndefined();
});
