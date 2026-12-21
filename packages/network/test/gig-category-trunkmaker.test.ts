import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a trunkmaker gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a trunkmaker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 trunkmakers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two trunkmakers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a trunkmaker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three trunkmakers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no trunkmakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a trunkmakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two trunkmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a trunkmaker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("trunk making activity form is labor_moving (reviewer)", () => {
  expect(parseGigPosting("post a gig: need trunk making help in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need trunkmaking help in Brooklyn, $50/hr").category).toBe("labor_moving");
});
