import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a buccinaist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a buccinaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a buccina player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 buccinaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two buccina players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});

test("a refused buccinaist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a buccinaist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no buccinaists needed").category).toBeUndefined();
});

test("buccinaist requests start a gig, questions do not", () => {
  expect(isGigCommand("need a buccinaist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a buccina player in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 buccinaists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a buccinaist?")).toBe(false);
});

test("lookalikes and other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a buccinaistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});
