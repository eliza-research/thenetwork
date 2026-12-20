import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a medic gig reads as event_staff like a security guard or bouncer gig", () => {
  expect(parseGigPosting("post a gig: need a medic in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 medics in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two medics in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a security guard in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bouncer in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a medic")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three medics").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no medics needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a medicx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need medical help in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two medics in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a medic?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
