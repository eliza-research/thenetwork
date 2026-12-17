import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a timbalero gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a timbalero in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a timbalera in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 timbaleros in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("timbaleros are counted, started, and refused like other gig roles", () => {
  expect(parseGigPosting("post a gig: need 2 timbaleros in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two timbaleras in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(isGigCommand("need a timbalero in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a timbalera in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 timbaleros in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need a tutor, not a timbalero")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("post a gig: no timbaleros needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no timbaleras needed").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});
