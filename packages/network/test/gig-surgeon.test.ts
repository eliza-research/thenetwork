import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("surgeon counts read as slots like electrician counts", () => {
  expect(parseGigPosting("post a gig: need 2 surgeons in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two surgeons in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 electricians in Brooklyn, $50/hr").slots).toBe(2);
  // No dedicated category fits, so surgeon keeps the general_task fallback like electrician.
  expect(parseGigPosting("post a gig: need a surgeon in Brooklyn, $50/hr").category).toBeUndefined();
});

test("surgeon intake starts a gig, singular or counted, but not as a question", () => {
  expect(isGigCommand("need a surgeon in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 surgeons in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a surgeon?")).toBe(false);
  expect(isGigCommand("need a surgeonx in Brooklyn, $50/hr")).toBe(false);
});

test("a refused surgeon count is not slots, and a surgeon can offer naturally", () => {
  expect(parseGigPosting("post a gig: need a tutor, not 2 surgeons, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need three tutors, not two surgeons, $50/hr"))
    .toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseNaturalGigIntent("I'm a surgeon offering consultations, $50/hr")).toMatchObject({
    side: "offering", rateUnit: "hourly", rateMinCents: 5000,
  });
});
