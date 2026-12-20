import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an innkeeper gig reads as event_staff like a hostess gig", () => {
  expect(parseGigPosting("post a gig: need an innkeeper in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 innkeepers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two innkeepers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a hostess in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an innkeeper")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three innkeepers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no innkeepers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an innkeeperx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two innkeepers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an innkeeper?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("innkeepers described as existing staff are not the opening", () => {
  const bookkeeping = parseGigPosting("post a gig: bookkeeping for a hotel with two innkeepers in Brooklyn, $50/hr");
  expect(bookkeeping.category).toBe("writing_ops");
  expect(bookkeeping.slots).toBeUndefined();
  const staffed = parseGigPosting("post a gig: bookkeeping for a hotel staffed by two innkeepers, $50/hr");
  expect(staffed.category).toBe("writing_ops");
  expect(staffed.slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need two innkeepers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
});
