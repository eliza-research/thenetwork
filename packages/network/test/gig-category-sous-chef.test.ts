import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a sous chef gig reads as event_staff", () => {
  expect(parseGigPosting("post a gig: need a sous chef in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a sous-chef in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 sous chefs in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two sous-chefs in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need sous-chefing in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need sous chefing in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a sous chef")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three sous chefs").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no sous chefs needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no sous-chefing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not sous-chefing")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need sous-chefingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a sous in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a sous chef in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two sous chefs in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a sous chef?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a waiter in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("joined and underscore spellings route through gig intake", () => {
  expect(parseGigPosting("post a gig: need souschef in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need sous_chef in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need souschefing in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 souschefs in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two sous_chefs in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(isGigCommand("need a souschef in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not souschefing in Brooklyn, $50/hr")).toMatchObject({ category: "tutoring", slots: 2 });
});
