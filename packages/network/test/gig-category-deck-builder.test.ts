import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a deck builder gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a deck builder in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a deck-builder in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a deckbuilder in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 deck builders in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two deck-builders in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need deck building in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need deck-building in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need deckbuilding in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a deck builder")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three deck builders").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no deck builders needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no deck building needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no deck-building needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not deck building")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a deck builderx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need deck buildingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a deck in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a builder in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a deck builder in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a deck-builder in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two deck builders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a deck builder?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
