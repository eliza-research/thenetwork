import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a tugboat operator gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a tugboat operator in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need tugboat operators in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tug-boat operator in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tug boat operator in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 tugboat operators in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two tugboat operators in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need tugboat operating in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need tug-boat operating in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need tugboat operation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a tugboat operator")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three tugboat operators").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no tugboat operators needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no tugboat operating needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no tug-boat operating needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not tugboat operating")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not tug-boat operation").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tugboat operatorx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need tugboat operatingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tugboat in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an operator in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a tugboat operator in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a tug-boat operator in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two tugboat operators in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a tugboat operator?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("hiring/postposed refusal regression", () => {
  expect(isGigCommand("hiring a tugboat operator in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring tugboat operators in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need tugboat operators in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: tugboat operators are not needed").category).toBeUndefined();
});
