import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a decorator gig reads as creative like a stylist or floral gig", () => {
  expect(parseGigPosting("post a gig: need a decorator in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 decorators in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two decorators in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a stylist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a decorator request starts a gig and a refused decorator does not", () => {
  expect(isGigCommand("need a decorator in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 decorators in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a decorator")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no decorators needed").category).toBeUndefined();
});

test("other gig categories and lookalikes are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a decoratorx in Brooklyn, $50/hr").category).toBeUndefined();
});
