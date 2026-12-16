import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("osteopath counts read as slots like electrician counts", () => {
  expect(parseGigPosting("post a gig: need 2 osteopaths in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two osteopaths in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 electricians in Brooklyn, $50/hr").slots).toBe(2);
  // No dedicated category fits, so osteopath keeps the general_task fallback like electrician.
  expect(parseGigPosting("post a gig: need an osteopath in Brooklyn, $50/hr").category).toBeUndefined();
});

test("osteopath intake starts a gig, singular or counted, but not as a question", () => {
  expect(isGigCommand("need an osteopath in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 osteopaths in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need an osteopath?")).toBe(false);
  expect(isGigCommand("need an osteopathx in Brooklyn, $50/hr")).toBe(false);
});

test("a refused osteopath count is not slots, and an osteopath can offer naturally", () => {
  expect(parseGigPosting("post a gig: need a tutor, not 2 osteopaths, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need three tutors, not two osteopaths, $50/hr"))
    .toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseNaturalGigIntent("I'm an osteopath offering consultations, $50/hr")).toMatchObject({
    side: "offering", rateUnit: "hourly", rateMinCents: 5000,
  });
});
