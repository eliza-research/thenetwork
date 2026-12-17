import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a jarabero gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a jarabero in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 jaraberos in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a jarabe dancer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need two jarabe dancers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("jarabero count, refusal, and start intent", () => {
  expect(parseGigPosting("post a gig: need two jaraberos in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a jarabero")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no jaraberos needed").category).toBeUndefined();
  expect(isGigCommand("need a jarabero in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 jaraberos in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a jarabero?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});
