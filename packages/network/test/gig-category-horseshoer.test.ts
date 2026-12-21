import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a horseshoer gig reads as labor_moving like a welder gig", () => {
  expect(parseGigPosting("post a gig: need a horseshoer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 horseshoers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two horseshoers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a horseshoer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three horseshoers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no horseshoers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a horseshoerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two horseshoers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a horseshoer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("farrier synonym is labor_moving with slots (review)", () => {
  expect(parseGigPosting("post a gig: need 2 farriers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
});
