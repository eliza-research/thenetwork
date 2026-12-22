import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a ramen chef gig reads as event_staff like a bartender gig", () => {
  expect(parseGigPosting("post a gig: need a ramen chef in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need ramen chefs in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a ramen-chef in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need ramen-chefs in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 ramen chefs in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two ramen-chefs in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: hiring a ramen chef in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: hiring ramen chefs in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: hiring 2 ramen chefs in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: hiring two ramen chefs in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: looking for ramen chefs in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need ramen making in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need ramen-making in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a ramen chef")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three ramen chefs").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no ramen chefs needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no ramen making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no ramen-making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not ramen making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: ramen chefs are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: ramen chefs aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: ramen chefs are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a ramen chef is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a ramen-chef isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: ramen chefs not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: ramen chefs no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: ramen chefs will not be needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: ramen chefs won't be required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: ramen making is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: ramen-making isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: ramen making is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a ramen chefx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need ramen makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need ramen in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a chef in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a ramen chef in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need ramen chefs in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for ramen-chefs in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a ramen chef in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring ramen chefs in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 ramen chefs in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two ramen chefs in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two ramen chefs in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a ramen chef?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
