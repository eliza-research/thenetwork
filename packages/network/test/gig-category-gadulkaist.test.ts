import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a gadulkaist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a gadulkaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 gadulkaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two gadulkaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted gadulkaists start a gig, questions and refusals do not", () => {
  expect(isGigCommand("need 2 gadulkaists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two gadulkaists?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 tutors, not a gadulkaist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two gadulkaists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no gadulkaists needed").category).toBeUndefined();
});

test("a gadulkaist audience or lookalike does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need a tutor for three gadulkaists")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("post a gig: need a tutor for three gadulkaists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need a gadulka in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a gadulkaistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});
