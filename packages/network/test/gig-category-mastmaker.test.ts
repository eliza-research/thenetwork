import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a mastmaker gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a mastmaker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need mastmakers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mast maker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mast-maker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 mast makers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two mast makers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need mastmaking in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need mast making in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need mast-making in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a mast maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three mast makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no mast makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no mastmaking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no mast making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not mast making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not mast-making").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a mastmakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need mast makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mast in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a mast maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a mastmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two mast makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need mastmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for mast makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring mastmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a mast maker?")).toBe(false);
});

test("hiring singular mastmaker form", () => {
  expect(isGigCommand("hiring a mastmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a mast maker in Brooklyn, $50/hr")).toBe(true);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
