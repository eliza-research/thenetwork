import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a referee gig reads as event_staff like a hostess or coat check gig", () => {
  expect(parseGigPosting("post a gig: need a referee in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 referees in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two referees in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a hostess in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("referee is a counted/start gig role, and refused referees do not set the category", () => {
  expect(isGigCommand("need a referee in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 3 referees in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a referee")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no referees needed").category).toBeUndefined();
});

test("a referee lookalike, the verb, or a question does not read as a referee gig command", () => {
  expect(parseGigPosting("post a gig: need a refereex in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("Need a referee?")).toBe(false);
  expect(isGigCommand("Can you referee a match on Saturday?")).toBe(false);
});
