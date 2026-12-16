import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("midwife counts read as slots like electrician counts", () => {
  expect(parseGigPosting("post a gig: need 2 midwives in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two midwives in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 electricians in Brooklyn, $50/hr").slots).toBe(2);
  // No dedicated category fits, so midwife keeps the general_task fallback like electrician.
  expect(parseGigPosting("post a gig: need a midwife in Brooklyn, $50/hr").category).toBeUndefined();
});

test("midwife intake starts a gig, singular or counted, but not as a question", () => {
  expect(isGigCommand("need a midwife in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 midwives in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a midwife?")).toBe(false);
  expect(isGigCommand("need a midwifex in Brooklyn, $50/hr")).toBe(false);
});

test("a refused midwife count is not slots, and a midwife can offer naturally", () => {
  expect(parseGigPosting("post a gig: need a tutor, not 2 midwives, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need three tutors, not two midwives, $50/hr"))
    .toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseNaturalGigIntent("I'm a midwife offering prenatal care, $50/hr")).toMatchObject({
    side: "offering", rateUnit: "hourly", rateMinCents: 5000,
  });
});
