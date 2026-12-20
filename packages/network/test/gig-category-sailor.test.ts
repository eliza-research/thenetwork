import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a sailor gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a sailor in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 sailors in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two sailors in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a sailor")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three sailors").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no sailors needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a sailorx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two sailors in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a sailor?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need an assistant in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("seaman/seamen synonym reads as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a seaman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 seamen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
});
