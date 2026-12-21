import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a gelato maker gig reads as event_staff", () => {
  expect(parseGigPosting("post a gig: need a gelato maker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a gelato-maker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a gelatomaker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a gelato_maker in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 gelato makers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two gelato-makers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a gelatiere in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 gelatieri in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need gelato-making in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need gelato making in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need gelatomaking in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a gelato maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three gelato makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no gelato makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no gelato-making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not gelato-making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: gelato-making is not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: gelato makers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: gelatiere is not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: gelatieres aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: gelatieri are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need gelato-makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a gelato in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a gelato maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a gelato-maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a gelatiere in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two gelato makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a gelato maker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a waiter in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a sommelier in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
