import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a gambist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a gambist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 gambists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted and singular gambist requests start a gig with slots", () => {
  expect(isGigCommand("need a gambist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 gambists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two gambists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 gambists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two gambists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(isGigCommand("Need a gambist?")).toBe(false);
});

test("a refused gambist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a gambist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no gambists needed").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a bookseller, $50/hr").category).toBeUndefined();
});
