import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("chocolatier counts read as event_staff slots like caterer", () => {
  expect(parseGigPosting("post a gig: need a chocolatier in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 chocolatiers in Brooklyn, $50/hr"))
    .toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two chocolatiers in Brooklyn, $50/hr"))
    .toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a caterer in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("chocolatier intake starts a gig, singular or counted, but not as a question", () => {
  expect(isGigCommand("need a chocolatier in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 chocolatiers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a chocolatier?")).toBe(false);
  expect(isGigCommand("need a chocolatierx in Brooklyn, $50/hr")).toBe(false);
});

test("a refused chocolatier count is not slots, and a chocolatier can offer naturally", () => {
  expect(parseGigPosting("post a gig: need a tutor, not 2 chocolatiers, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need three tutors, not two chocolatiers, $50/hr"))
    .toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseNaturalGigIntent("I'm a chocolatier offering truffles, $50/hr")).toMatchObject({
    side: "offering", category: "event_staff", rateUnit: "hourly", rateMinCents: 5000,
  });
});
