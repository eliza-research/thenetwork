import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a pastry chef gig reads as event_staff", () => {
  expect(parseGigPosting("post a gig: need a pastry chef in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a pastry-chef in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 pastry chefs in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two pastry-chefs in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need pastry-making in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need pastry making in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a pastry chef")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three pastry chefs").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no pastry chefs needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no pastry-making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not pastry-making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need pastry-makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a pastry in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a pastry cook in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 patissiers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need a pâtissier in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: no pastry cooks needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no patissiers needed").category).toBeUndefined();
  expect(isGigCommand("need a pastry cook in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a pastry chef in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a pastry-chef in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two pastry chefs in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a pastry chef?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a waiter in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
