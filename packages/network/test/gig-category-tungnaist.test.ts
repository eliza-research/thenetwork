import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a tungnaist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a tungnaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 tungnaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two tungnaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a counted tungnaist request starts a gig, a question does not", () => {
  expect(isGigCommand("need two tungnaists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need two tungnaists?")).toBe(false);
  expect(isGigCommand("We don't need two tungnaists in Brooklyn, $50/hr")).toBe(false);
});

test("a tungnaist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor for three tungnaists")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("need a tutor for three tungnaists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a tungnaist")).toMatchObject({ category: "tutoring", slots: 2 });
});

test("a bare tungna or a tungnaist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a tungna in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tungnaistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
