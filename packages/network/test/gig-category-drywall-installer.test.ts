import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a drywall installer gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a drywall installer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a drywall hanger in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a drywall finisher in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a drywall-installer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a dry-wall installer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("counted drywall installer, hanger, and finisher gigs carry their slots", () => {
  expect(parseGigPosting("post a gig: need 2 drywall installers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two drywall hangers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need 3 drywall finishers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 3 });
  expect(parseGigPosting("post a gig: need 2 drywall-installers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two dry-wall hangers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 dry-wall-finishers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a drywall installer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a drywall hanger")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three drywall finishers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no drywall installers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no drywall hangers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 drywall installerx in Brooklyn, $50/hr").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need an installer in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need drywall in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(isGigCommand("need two drywall installers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a drywall installer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("drywaller(s) classify and count", () => {
  expect(parseGigPosting("post a gig: need a drywaller in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 drywallers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
});
