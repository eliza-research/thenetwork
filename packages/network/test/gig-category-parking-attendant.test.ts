import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a parking attendant gig reads as event_staff like a valet gig", () => {
  expect(parseGigPosting("post a gig: need a parking attendant in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 parking attendants in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two parking attendants in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need attended parking in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a valet in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a parking attendant")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three parking attendants").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no parking attendants needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a parking attendantx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need parking in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two parking attendants in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a parking attendant?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
