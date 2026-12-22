import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a hornmaker gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a hornmaker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need hornmakers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a horn maker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a horn-maker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 horn makers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two horn makers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need hornmaking in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need horn making in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need horn-making in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a horn maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three horn makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no horn makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no hornmaking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no horn making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not horn making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not horn-making").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a hornmakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need horn makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a horn in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a horn maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a hornmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two horn makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a horn maker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("bare-plural hornmaker requests start a gig", () => {
  expect(isGigCommand("need hornmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for horn makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring hornmakers in Brooklyn, $50/hr")).toBe(true);
});
