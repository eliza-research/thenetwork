import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a sagatist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a sagatist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 sagatists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two sagatists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted sagatists start a gig, questions and refusals do not", () => {
  expect(isGigCommand("need 2 sagatists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two sagatists?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 tutors, not a sagatist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two sagatists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no sagatists needed").category).toBeUndefined();
});

test("a sagatist audience or lookalike does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need a tutor for three sagatists")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("post a gig: need a tutor for three sagatists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need a sagat in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a sagatistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});
