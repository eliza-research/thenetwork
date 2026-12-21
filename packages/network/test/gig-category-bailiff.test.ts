import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a bailiff gig reads as event_staff like a bouncer gig", () => {
  expect(parseGigPosting("post a gig: need a bailiff in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 bailiffs in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two bailiffs in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need bailiff work in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need bailiff-work in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need bailiff working in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need bailiffwork in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need bailiff_work in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bouncer in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a bailiff")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three bailiffs").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no bailiffs needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no bailiff work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not bailiff work")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not bailiff-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not bailiffwork").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not bailiff_work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a bailiffx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need bail in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a bailiff in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two bailiffs in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a bailiff?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
