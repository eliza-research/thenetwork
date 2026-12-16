import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("prosthetist counts read as slots like electrician counts", () => {
  expect(parseGigPosting("post a gig: need 2 prosthetists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two prosthetists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 electricians in Brooklyn, $50/hr").slots).toBe(2);
  // No dedicated category fits a prosthetist, so it keeps the general_task
  // fallback like electrician.
  expect(parseGigPosting("post a gig: need a prosthetist in Brooklyn, $50/hr").category).toBeUndefined();
});

test("prosthetist intake starts a gig, singular or counted, but not as a question", () => {
  expect(isGigCommand("need a prosthetist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 prosthetists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a prosthetist?")).toBe(false);
  expect(isGigCommand("need a prosthetistx in Brooklyn, $50/hr")).toBe(false);
});

test("a refused prosthetist count is not slots, and a prosthetist can offer naturally", () => {
  expect(parseGigPosting("post a gig: need a tutor, not 2 prosthetists, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need three tutors, not two prosthetists, $50/hr"))
    .toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseNaturalGigIntent("I'm a prosthetist offering fittings, $50/hr")).toMatchObject({
    side: "offering", rateUnit: "hourly", rateMinCents: 5000,
  });
});
