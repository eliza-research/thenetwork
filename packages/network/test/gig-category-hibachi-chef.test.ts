import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a hibachi chef gig reads as event_staff like a bartender gig", () => {
  expect(parseGigPosting("post a gig: need a hibachi chef in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need hibachi chefs in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a hibachi-chef in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 hibachi chefs in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two hibachi chefs in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need hibachi cooking in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need hibachi-cooking in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a hibachi chef")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three hibachi chefs").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no hibachi chefs needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no hibachi cooking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no hibachi-cooking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not hibachi cooking")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not hibachi-cooking").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a hibachi chefx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need hibachi cookingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a hibachi in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a chef in Brooklyn, $50/hr").category).toBeUndefined();
});

test("bare-plural hibachi chef postings are gig commands", () => {
  expect(isGigCommand("need hibachi chefs in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for hibachi chefs in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("seeking hibachi-chefs in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring hibachi chefs in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a hibachi chef in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two hibachi chefs in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need hibachi chefs?")).toBe(false);
  expect(isGigCommand("Hiring hibachi chefs?")).toBe(false);
});

test("bare-plural hibachi chef requests supply a title", () => {
  expect(parseGigPosting("need hibachi chefs in Brooklyn, $50/hr").title).toBe("hibachi chefs");
  expect(parseGigPosting("hiring hibachi chefs in Brooklyn, $50/hr").title).toBe("hibachi chefs");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("hiring/postposed refusal regression", () => {
  expect(isGigCommand("hiring a hibachi chef in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring hibachi chefs in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need hibachi chefs in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: hibachi chefs are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: hibachi cooking is not needed").category).toBeUndefined();
});
