import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a tuckpointer gig reads as labor_moving like a mason gig", () => {
  expect(parseGigPosting("post a gig: need a tuckpointer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 tuckpointers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two tuckpointers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need tuckpointing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mason in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a tuckpointer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three tuckpointers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no tuckpointers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tuckpointerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need tuckpoint in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two tuckpointers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a tuckpointer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("open/hyphenated tuck pointer forms are labor_moving (reviewer)", () => {
  expect(parseGigPosting("post a gig: need a tuck pointer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 tuck-pointers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need tuck-pointing in Brooklyn, $50/hr").category).toBe("labor_moving");
});
