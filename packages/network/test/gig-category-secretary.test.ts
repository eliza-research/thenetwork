import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a secretary gig reads as writing_ops like an assistant gig", () => {
  expect(parseGigPosting("post a gig: need a secretary in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 secretaries in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need two secretaries in Brooklyn, $50/hr")).toMatchObject({ category: "writing_ops", slots: 2 });
  expect(parseGigPosting("post a gig: need secretarial help in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need an assistant in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a secretary")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three secretaries").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no secretaries needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no secretarial needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not secretarial")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a secretaryx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need secretarialx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a secret in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a secretary in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two secretaries in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a secretary?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a writer in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
