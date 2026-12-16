import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("mortician counts read as slots like electrician counts", () => {
  expect(parseGigPosting("post a gig: need 2 morticians in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two morticians in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 electricians in Brooklyn, $50/hr").slots).toBe(2);
  // No dedicated category fits, so mortician keeps the general_task fallback like electrician.
  expect(parseGigPosting("post a gig: need a mortician in Brooklyn, $50/hr").category).toBeUndefined();
});

test("mortician intake starts a gig, singular or counted, but not as a question", () => {
  expect(isGigCommand("need a mortician in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 morticians in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a mortician?")).toBe(false);
  expect(isGigCommand("need a morticianx in Brooklyn, $50/hr")).toBe(false);
});

test("a refused mortician count is not slots, and a mortician can offer naturally", () => {
  expect(parseGigPosting("post a gig: need a tutor, not 2 morticians, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need three tutors, not two morticians, $50/hr"))
    .toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseNaturalGigIntent("I'm a mortician offering funeral services, $50/hr")).toMatchObject({
    side: "offering", rateUnit: "hourly", rateMinCents: 5000,
  });
});
