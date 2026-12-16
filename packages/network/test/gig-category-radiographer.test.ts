import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("radiographer counts read as slots like electrician counts", () => {
  expect(parseGigPosting("post a gig: need 2 radiographers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two radiographers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 electricians in Brooklyn, $50/hr").slots).toBe(2);
  // No dedicated category fits and "radiographer" is not the photography
  // "photographer" hint, so it keeps the general_task fallback like electrician.
  expect(parseGigPosting("post a gig: need a radiographer in Brooklyn, $50/hr").category).toBeUndefined();
});

test("radiographer intake starts a gig, singular or counted, but not as a question", () => {
  expect(isGigCommand("need a radiographer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 radiographers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a radiographer?")).toBe(false);
  expect(isGigCommand("need a radiographerx in Brooklyn, $50/hr")).toBe(false);
});

test("a refused radiographer count is not slots, and a radiographer can offer naturally", () => {
  expect(parseGigPosting("post a gig: need a tutor, not 2 radiographers, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need three tutors, not two radiographers, $50/hr"))
    .toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseNaturalGigIntent("I'm a radiographer offering imaging sessions, $50/hr")).toMatchObject({
    side: "offering", rateUnit: "hourly", rateMinCents: 5000,
  });
});
