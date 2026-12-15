import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a brewer gig reads as event_staff like a bartender gig", () => {
  expect(parseGigPosting("post a gig: need a brewer in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 brewers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two brewers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two freelance brewers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("brewer requests reach gig intake, singular and counted", () => {
  expect(isGigCommand("need a brewer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 brewers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two brewers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two brewers?")).toBe(false);
  expect(parseGigPosting("post a gig: need a brewer in Brooklyn, $50/hr").slots).toBeUndefined();
});

test("a brewer offering services reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm a brewer offering tastings in Brooklyn, $50/hr")).toMatchObject({
    side: "offering", category: "event_staff", rateUnit: "hourly", rateMinCents: 5000,
  });
});

test("refused or audience brewers do not supply the category or count", () => {
  expect(parseGigPosting("post a gig: no brewers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a brewer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for brewers").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: brewery tour in Brooklyn, $50/hr").category).toBeUndefined();
});
