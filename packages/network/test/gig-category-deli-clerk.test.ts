import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a deli clerk gig reads as event_staff like a bartender gig", () => {
  expect(parseGigPosting("post a gig: need a deli clerk in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need deli clerks in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a deli-clerk in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 deli clerks in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two deli-clerks in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need deli clerking in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need deli-clerking in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a deli clerk")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three deli clerks").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no deli clerks needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no deli clerking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not deli clerking")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not deli-clerking").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a deli clerkx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need deli clerkingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a deli in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a clerk in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a deli clerk in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a deli-clerk in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two deli clerks in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a deli clerk?")).toBe(false);
});

test("bare-plural deli clerk requests start a gig", () => {
  expect(isGigCommand("need deli clerks in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for deli clerks in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring deli clerks in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need deli-clerks in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for deli-clerks in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring deli-clerks in Brooklyn, $50/hr")).toBe(true);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a waiter in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
