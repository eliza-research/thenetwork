import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a pantry cook gig reads as event_staff", () => {
  expect(parseGigPosting("post a gig: need a pantry cook in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a pantry-cook in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 pantry cooks in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two pantry-cooks in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need pantry-cooking in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need pantry cooking in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a pantry cook")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three pantry cooks").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no pantry cooks needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no pantry-cooking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not pantry-cooking")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need pantry-cookingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a pantry in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a pantry cook in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a pantry-cook in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two pantry cooks in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a pantry cook?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a waiter in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
