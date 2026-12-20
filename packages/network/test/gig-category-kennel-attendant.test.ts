import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a kennel attendant gig reads as labor_moving like a gardener gig", () => {
  expect(parseGigPosting("post a gig: need a kennel attendant in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 kennel attendants in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two kennel attendants in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a kennel attendant")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three kennel attendants").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no kennel attendants needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a kennel attendantx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two kennel attendants in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a kennel attendant?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
