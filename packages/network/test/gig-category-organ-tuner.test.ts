import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an organ tuner gig reads as labor_moving like an exterminator gig", () => {
  expect(parseGigPosting("post a gig: need an organ tuner in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 organ tuners in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two organ tuners in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need an organ-tuner in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an organ_tuner in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an organtuner in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need organ tuning in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need organ-tuning in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need organ_tuning in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need organtuning in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need organ tuner work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need organ-tuner-work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an exterminator in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an organ tuner")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three organ tuners").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no organ tuners needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no organ tuning needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not organ tuning")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not organ-tuning").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not organtuning").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 tutors, not organ_tuner work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need an organ tunerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an organ in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tuner in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need an organ tuner in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need an organ-tuner in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two organ tuners in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an organ tuner?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
