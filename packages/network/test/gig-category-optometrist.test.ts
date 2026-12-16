import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("optometrist counts read as slots like electrician counts", () => {
  expect(parseGigPosting("post a gig: need 2 optometrists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two optometrists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 electricians in Brooklyn, $50/hr").slots).toBe(2);
  // No dedicated category fits an optometrist, so it keeps the general_task
  // fallback like electrician instead of matching an unrelated hint.
  expect(parseGigPosting("post a gig: need an optometrist in Brooklyn, $50/hr").category).toBeUndefined();
});

test("optometrist intake starts a gig, singular or counted, but not as a question", () => {
  expect(isGigCommand("need an optometrist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 optometrists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need an optometrist?")).toBe(false);
  expect(isGigCommand("need an optometristx in Brooklyn, $50/hr")).toBe(false);
});

test("a refused optometrist count is not slots, and an optometrist can offer naturally", () => {
  expect(parseGigPosting("post a gig: need a tutor, not 2 optometrists, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need three tutors, not two optometrists, $50/hr"))
    .toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseNaturalGigIntent("I'm an optometrist offering eye exams, $50/hr")).toMatchObject({
    side: "offering", rateUnit: "hourly", rateMinCents: 5000,
  });
});
