import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an umpire gig reads as event_staff like a hostess or coat check gig", () => {
  expect(parseGigPosting("post a gig: need an umpire in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 umpires in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two umpires in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a hostess in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("umpire is a counted/start gig role, and refused umpires do not set the category", () => {
  expect(isGigCommand("need an umpire in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 3 umpires in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not an umpire")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no umpires needed").category).toBeUndefined();
});

test("an umpire lookalike or a question does not read as an umpire gig", () => {
  expect(parseGigPosting("post a gig: need an umpirex in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("Need an umpire?")).toBe(false);
});
