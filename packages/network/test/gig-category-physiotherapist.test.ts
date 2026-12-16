import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("physiotherapist counts read as slots like electrician counts", () => {
  expect(parseGigPosting("post a gig: need 2 physiotherapists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two physiotherapists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 electricians in Brooklyn, $50/hr").slots).toBe(2);
  // No dedicated category fits, so it keeps the general_task fallback like electrician.
  expect(parseGigPosting("post a gig: need a physiotherapist in Brooklyn, $50/hr").category).toBeUndefined();
});

test("physiotherapist intake starts a gig, singular or counted, but not as a question", () => {
  expect(isGigCommand("need a physiotherapist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 physiotherapists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a physiotherapist?")).toBe(false);
  expect(isGigCommand("need a physiotherapistx in Brooklyn, $50/hr")).toBe(false);
});

test("a refused physiotherapist count is not slots, and a physiotherapist can offer naturally", () => {
  expect(parseGigPosting("post a gig: need a tutor, not 2 physiotherapists, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need three tutors, not two physiotherapists, $50/hr"))
    .toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseNaturalGigIntent("I'm a physiotherapist offering rehab sessions, $50/hr")).toMatchObject({
    side: "offering", rateUnit: "hourly", rateMinCents: 5000,
  });
});
