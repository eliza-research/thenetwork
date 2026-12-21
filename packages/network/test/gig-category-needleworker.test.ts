import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a needleworker gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a needleworker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 needleworkers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two needleworkers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need needlework in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a needleworker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three needleworkers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no needleworkers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a needleworkerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need needleworkx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two needleworkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a needleworker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
