import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a coroner gig reads as labor_moving like an exterminator gig", () => {
  expect(parseGigPosting("post a gig: need a coroner in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 coroners in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two coroners in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need coroner work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need coroner-work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need coroner working in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need coronerwork in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need coroner_work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an exterminator in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a coroner")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three coroners").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no coroners needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no coroner work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not coroner work")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not coroner-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not coronerwork").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not coroner_work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a coronerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a corona in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a coroner in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two coroners in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a coroner?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
