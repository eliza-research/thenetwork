import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("surveyor counts read as labor_moving slots like painter", () => {
  expect(parseGigPosting("post a gig: need a surveyor in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 surveyors in Brooklyn, $50/hr"))
    .toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two surveyors in Brooklyn, $50/hr"))
    .toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a painter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("surveyor intake starts a gig, singular or counted, but not as a question or lookalike", () => {
  expect(isGigCommand("need a surveyor in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 surveyors in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a surveyor?")).toBe(false);
  expect(isGigCommand("need a surveyorx in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("post a gig: need a survey in Brooklyn, $50/hr").category).toBeUndefined();
});

test("a refused surveyor count is not slots, and a surveyor can offer naturally", () => {
  expect(parseGigPosting("post a gig: need a tutor, not 2 surveyors, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need three tutors, not two surveyors, $50/hr"))
    .toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseNaturalGigIntent("I'm a surveyor offering land surveys, $50/hr")).toMatchObject({
    side: "offering", category: "labor_moving", rateUnit: "hourly", rateMinCents: 5000,
  });
});
