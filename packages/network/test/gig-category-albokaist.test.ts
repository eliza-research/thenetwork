import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an albokaist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need an albokaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 albokaists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("albokaists are a counted gig role", () => {
  expect(parseGigPosting("post a gig: need 2 albokaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two albokaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(isGigCommand("need an albokaist in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 albokaists in Brooklyn")).toBe(true);
  expect(isGigCommand("Need an albokaist?")).toBe(false);
});

test("a refused albokaist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: not two albokaists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no albokaists needed").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
