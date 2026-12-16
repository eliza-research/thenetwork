import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("chiropractor counts read as slots like electrician counts", () => {
  expect(parseGigPosting("post a gig: need 2 chiropractors in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two chiropractors in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 electricians in Brooklyn, $50/hr").slots).toBe(2);
  // No dedicated category fits, so chiropractor keeps the general_task fallback like electrician.
  expect(parseGigPosting("post a gig: need a chiropractor in Brooklyn, $50/hr").category).toBeUndefined();
});

test("chiropractor intake starts a gig, singular or counted, but not as a question", () => {
  expect(isGigCommand("need a chiropractor in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 chiropractors in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a chiropractor?")).toBe(false);
  expect(isGigCommand("need a chiropractorx in Brooklyn, $50/hr")).toBe(false);
});

test("a refused chiropractor count is not slots, and a chiropractor can offer naturally", () => {
  expect(parseGigPosting("post a gig: need a tutor, not 2 chiropractors, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need three tutors, not two chiropractors, $50/hr"))
    .toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseNaturalGigIntent("I'm a chiropractor offering adjustments, $50/hr")).toMatchObject({
    side: "offering", rateUnit: "hourly", rateMinCents: 5000,
  });
});
