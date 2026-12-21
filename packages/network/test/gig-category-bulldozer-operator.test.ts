import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a bulldozer operator gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a bulldozer operator in Brooklyn, $45/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 bulldozer operators in Brooklyn, $45/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two bulldozer operators in Brooklyn, $45/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a bulldozer-operator in Brooklyn, $45/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need bulldozing in Brooklyn, $45/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $45/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a bulldozer operator")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three bulldozer operators").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no bulldozer operators needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no bulldozing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: without bulldozing").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no need for bulldozing").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no bulldozing, just tutoring").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a bulldozer operatorx in Brooklyn, $45/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need bulldozingx in Brooklyn, $45/hr").category).toBeUndefined();
  expect(isGigCommand("need two bulldozer operators in Brooklyn, $45/hr")).toBe(true);
  expect(isGigCommand("Need a bulldozer operator?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $25/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $25/hr").category).toBe("tutoring");
});
