import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a paramedic gig reads as event_staff with counted slots", () => {
  expect(parseGigPosting("post a gig: need a paramedic in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 paramedics in Brooklyn, $50/hr"))
    .toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two paramedics in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("paramedic intake starts a gig, singular or counted, but not as a question or lookalike", () => {
  expect(isGigCommand("need a paramedic in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 paramedics in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two paramedics in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a paramedic?")).toBe(false);
  expect(isGigCommand("need a paramedicx in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("post a gig: need a paramedicx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("a refused paramedic count is not slots, and a paramedic can offer naturally", () => {
  expect(parseGigPosting("post a gig: need a tutor, not 2 paramedics, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need three tutors, not two paramedics, $50/hr"))
    .toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseNaturalGigIntent("I'm a paramedic offering event coverage, $50/hr")).toMatchObject({
    side: "offering", category: "event_staff", rateUnit: "hourly", rateMinCents: 5000,
  });
});
