import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a claspmaker gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a claspmaker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need claspmakers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a clasp maker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a clasp-maker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 clasp makers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two clasp makers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need claspmaking in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need clasp making in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need clasp-making in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a clasp maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three clasp makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no clasp makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no claspmaking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no clasp making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not clasp making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not clasp-making").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a claspmakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need clasp makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a clasp in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a clasp maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a claspmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two clasp makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a clasp maker?")).toBe(false);
});

test("bare-plural claspmaker requests start a gig", () => {
  expect(isGigCommand("need claspmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for claspmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring claspmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need clasp makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for clasp makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring clasp makers in Brooklyn, $50/hr")).toBe(true);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
