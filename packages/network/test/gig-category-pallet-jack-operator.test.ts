import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a pallet jack operator gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a pallet jack operator in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a pallet-jack operator in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an electric pallet jack operator in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a manual pallet-jack operator in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 pallet jack operators in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two electric pallet jack operators in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need pallet jack operation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need pallet-jack operation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need electric pallet jack operation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need manual pallet jack operation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a pallet jack operator")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three pallet jack operators").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no pallet jack operators needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no pallet jack operation needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no electric pallet jack operation needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not pallet jack operation")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a pallet jack operatorx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need pallet jack operationx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a pallet in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a jack operator in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an operator in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a pallet jack operator in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need an electric pallet jack operator in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two pallet jack operators in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a pallet jack operator?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
