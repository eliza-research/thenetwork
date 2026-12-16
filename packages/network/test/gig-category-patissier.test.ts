import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a patissier gig reads as event_staff like a caterer or bartender gig", () => {
  expect(parseGigPosting("post a gig: need a patissier in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 patissiers in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a caterer in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("patissiers are counted, refused, and start a gig like other event staff", () => {
  expect(parseGigPosting("post a gig: need 2 patissiers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two patissiers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor, not a patissier").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: no patissiers needed").category).toBeUndefined();
  expect(isGigCommand("Need a patissier in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need 2 patissiers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two patissiers?")).toBe(false);
});

test("a patissier lookalike does not read as event_staff", () => {
  expect(parseGigPosting("post a gig: need a patissierx in Brooklyn, $50/hr").category).toBeUndefined();
});
