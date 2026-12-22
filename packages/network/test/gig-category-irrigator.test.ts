import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an irrigator gig reads as labor_moving like a gardener gig", () => {
  expect(parseGigPosting("post a gig: need an irrigator in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need irrigators in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 irrigators in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two irrigators in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need irrigation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need irrigating in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an irrigator")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three irrigators").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no irrigators needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no irrigation needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no irrigating needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not irrigation")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need an irrigatorx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need irrigationx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need an irrigator in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two irrigators in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an irrigator?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
