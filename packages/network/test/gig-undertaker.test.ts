import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("an undertaker gig reads as event_staff like a bartender or hostess gig", () => {
  expect(parseGigPosting("post a gig: need an undertaker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 undertakers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two undertakers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two freelance undertakers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("undertaker requests reach gig intake, singular and counted", () => {
  expect(isGigCommand("need an undertaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 undertakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two undertakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two undertakers?")).toBe(false);
  expect(parseGigPosting("post a gig: need an undertaker in Brooklyn, $50/hr").slots).toBeUndefined();
});

test("an undertaker offering services reads as a natural gig offer", () => {
  expect(parseNaturalGigIntent("I'm an undertaker offering funeral services in Brooklyn, $50/hr")).toMatchObject({
    side: "offering", category: "event_staff", rateUnit: "hourly", rateMinCents: 5000,
  });
});

test("refused or audience undertakers do not supply the category or count", () => {
  expect(parseGigPosting("post a gig: no undertakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not an undertaker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for undertakers").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need an undertakerx in Brooklyn, $50/hr").category).toBeUndefined();
});
