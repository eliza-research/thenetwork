import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a bandoneonist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a bandoneonist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 bandoneonists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted and singular bandoneonist requests start a gig with slots", () => {
  expect(isGigCommand("need a bandoneonist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 bandoneonists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two bandoneonists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 bandoneonists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two bandoneonists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(isGigCommand("Need a bandoneonist?")).toBe(false);
});

test("a refused bandoneonist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a bandoneonist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no bandoneonists needed").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a bookseller, $50/hr").category).toBeUndefined();
});
