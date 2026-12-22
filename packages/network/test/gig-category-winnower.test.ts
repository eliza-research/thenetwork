import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a winnower gig reads as labor_moving like a gardener gig", () => {
  expect(parseGigPosting("post a gig: need a winnower in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need winnowers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 winnowers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two winnowers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need winnowing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need grain winnowing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need grain-winnowing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a winnower")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three winnowers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no winnowers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no winnowing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no grain-winnowing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not winnowing")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not grain winnowing").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a winnowerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a winnow in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a winnower in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two winnowers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a winnower?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
