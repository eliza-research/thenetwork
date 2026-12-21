import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a hoist operator gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a hoist operator in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a hoist-operator in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tower hoist operator in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mobile hoist-operator in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an overhead hoist operator in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 hoist operators in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two tower hoist operators in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need hoist operation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need hoist-operation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need overhead hoist operation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need hoisting in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a hoist operator")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three hoist operators").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no hoist operators needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no hoist operation needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no overhead hoist operation needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no hoisting needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not hoist operation")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not hoisting")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a hoist operatorx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need hoist operationx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need hoistingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a hoist in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an operator in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a hoist operator in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a tower hoist operator in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two hoist operators in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a hoist operator?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
