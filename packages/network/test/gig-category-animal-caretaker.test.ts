import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an animal caretaker gig reads as labor_moving like a housekeeper gig", () => {
  expect(parseGigPosting("post a gig: need an animal caretaker in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 animal caretakers in Brooklyn, $25/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two animal caretakers in Brooklyn, $25/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a housekeeper in Brooklyn, $25/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an animal caretaker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three animal caretakers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no animal caretakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an animal caretakerx in Brooklyn, $25/hr").category).toBeUndefined();
  expect(isGigCommand("need two animal caretakers in Brooklyn, $25/hr")).toBe(true);
  expect(isGigCommand("Need an animal caretaker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
