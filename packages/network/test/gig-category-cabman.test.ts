import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a cabman gig reads as event_staff like a chauffeur gig", () => {
  expect(parseGigPosting("post a gig: need a cabman in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a cabwoman in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 cabmen in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two cabwomen in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a cabman")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three cabmen").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no cabmen needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a cabmanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two cabmen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a cabman?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need an assistant in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("cab driver and spaced/hyphenated cabman spellings also read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a cab driver in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 cab drivers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a cab-man in Brooklyn, $50/hr").category).toBe("event_staff");
});
