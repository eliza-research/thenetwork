import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a kanjiraist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a kanjiraist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 kanjiraists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two kanjiraists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a counted kanjiraist request starts a gig, a question does not", () => {
  expect(isGigCommand("need two kanjiraists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need two kanjiraists?")).toBe(false);
  expect(isGigCommand("We don't need two kanjiraists in Brooklyn, $50/hr")).toBe(false);
});

test("a kanjiraist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor for three kanjiraists")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("need a tutor for three kanjiraists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a kanjiraist")).toMatchObject({ category: "tutoring", slots: 2 });
});

test("a bare kanjira or a kanjiraist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a kanjira in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a kanjiraistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
