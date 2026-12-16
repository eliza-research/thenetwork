import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("podiatrist counts read as slots like electrician counts", () => {
  expect(parseGigPosting("post a gig: need 2 podiatrists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two podiatrists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 electricians in Brooklyn, $50/hr").slots).toBe(2);
  // No dedicated category fits, so podiatrist keeps the general_task fallback like electrician.
  expect(parseGigPosting("post a gig: need a podiatrist in Brooklyn, $50/hr").category).toBeUndefined();
});

test("podiatrist intake starts a gig, singular or counted, but not as a question", () => {
  expect(isGigCommand("need a podiatrist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 podiatrists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a podiatrist?")).toBe(false);
  expect(isGigCommand("need a podiatristx in Brooklyn, $50/hr")).toBe(false);
});

test("a refused podiatrist count is not slots, and a podiatrist can offer naturally", () => {
  expect(parseGigPosting("post a gig: need a tutor, not 2 podiatrists, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need three tutors, not two podiatrists, $50/hr"))
    .toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseNaturalGigIntent("I'm a podiatrist offering consultations, $50/hr")).toMatchObject({
    side: "offering", rateUnit: "hourly", rateMinCents: 5000,
  });
});
