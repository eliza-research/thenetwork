import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a kitchen expediter gig reads as event_staff", () => {
  expect(parseGigPosting("post a gig: need a kitchen expediter in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a kitchen-expediter in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 kitchen expediters in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two kitchen-expediters in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need kitchen-expediting in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need kitchen expediting in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a kitchen expeditor in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 kitchen expeditors in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two kitchen-expeditors in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a kitchen expediter")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three kitchen expediters").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no kitchen expediters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no kitchen-expediting needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not kitchen-expediting")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need kitchen-expeditingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need expediting in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no kitchen expeditors needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a kitchen expeditorx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a kitchen expeditor in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a kitchen expediter in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two kitchen expediters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a kitchen expediter?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a waiter in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
