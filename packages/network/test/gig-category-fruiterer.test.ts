import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a fruiterer gig reads as event_staff like a sommelier gig", () => {
  expect(parseGigPosting("post a gig: need a fruiterer in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need fruiterers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 fruiterers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two fruiterers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need fruit selling in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need fruit-selling in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need fruit  selling in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a sommelier in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a fruiterer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three fruiterers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no fruiterers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no fruit selling needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no fruit-selling needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not fruit selling")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not fruit-selling").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a fruitererx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need fruit sellingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need fruit in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a fruiterer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two fruiterers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a fruiterer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
