import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a flight attendant gig reads as event_staff like a hostess gig", () => {
  expect(parseGigPosting("post a gig: need a flight attendant in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 flight attendants in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two flight attendants in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a hostess in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a flight attendant")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three flight attendants").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no flight attendants needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a flight attendantx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two flight attendants in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a flight attendant?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
