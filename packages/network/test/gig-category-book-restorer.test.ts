import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a book restorer gig reads as creative like a florist gig", () => {
  expect(parseGigPosting("post a gig: need a book restorer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a bookrestorer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 book restorers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two bookrestorers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need book restoration in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need book restoring in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a book-restorer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 book-restorers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need book-restoration in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need book restorations in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an illustrator in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a book restorer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three book restorers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no book restorers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a book restorerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need book restorationx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a book in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two book restorers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a book restorer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
