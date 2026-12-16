import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("audiologist counts read as slots like electrician counts", () => {
  expect(parseGigPosting("post a gig: need 2 audiologists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two audiologists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 2 electricians in Brooklyn, $50/hr").slots).toBe(2);
  // No dedicated category fits and "audiologist" is not the audio_video "audio" hint,
  // so it keeps the general_task fallback like electrician.
  expect(parseGigPosting("post a gig: need an audiologist in Brooklyn, $50/hr").category).toBeUndefined();
});

test("audiologist intake starts a gig, singular or counted, but not as a question", () => {
  expect(isGigCommand("need an audiologist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 audiologists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need an audiologist?")).toBe(false);
  expect(isGigCommand("need an audiologistx in Brooklyn, $50/hr")).toBe(false);
});

test("a refused audiologist count is not slots, and an audiologist can offer naturally", () => {
  expect(parseGigPosting("post a gig: need a tutor, not 2 audiologists, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need three tutors, not two audiologists, $50/hr"))
    .toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseNaturalGigIntent("I'm an audiologist offering hearing tests, $50/hr")).toMatchObject({
    side: "offering", rateUnit: "hourly", rateMinCents: 5000,
  });
});
