import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an ironsmith gig reads as labor_moving like a locksmith gig", () => {
  expect(parseGigPosting("post a gig: need an ironsmith in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 ironsmiths in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two ironsmiths in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need an iron smith in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 iron smiths in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need an iron-smith in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need ironsmithing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a locksmith in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an ironsmith")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three ironsmiths").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no ironsmiths needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an ironsmithx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need iron in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a smith in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two ironsmiths in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an ironsmith?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("ironsmithing activity form is labor_moving (reviewer)", () => {
  expect(parseGigPosting("post a gig: need ironsmithing help in Brooklyn, $50/hr").category).toBe("labor_moving");
});
