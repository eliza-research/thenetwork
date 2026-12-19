import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a riqist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a riqist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 riqists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two riqists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted riqists start a gig, questions and refusals do not", () => {
  expect(isGigCommand("need 2 riqists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two riqists?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 tutors, not a riqist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two riqists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no riqists needed").category).toBeUndefined();
});

test("a riqist audience or lookalike does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need a tutor for three riqists")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("post a gig: need a tutor for three riqists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: need a riq in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a riqistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});
