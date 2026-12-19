import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a changist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a changist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 changists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two changists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a counted changist request starts a gig, a question does not", () => {
  expect(isGigCommand("need two changists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need two changists?")).toBe(false);
  expect(isGigCommand("We don't need two changists in Brooklyn, $50/hr")).toBe(false);
});

test("a changist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor for three changists")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("need a tutor for three changists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a changist")).toMatchObject({ category: "tutoring", slots: 2 });
});

test("a bare chang or a changist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a chang in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a changistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
