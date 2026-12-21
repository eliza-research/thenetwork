import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an illusionist gig reads as creative like a magician gig", () => {
  expect(parseGigPosting("post a gig: need an illusionist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 illusionists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two illusionists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need illusionist work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need illusionist-work in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need illusionist working in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an illusionist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three illusionists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no illusionists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no illusionist work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not illusionist work")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not illusionist-work").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need an illusionistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an illusion in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need an illusionist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two illusionists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an illusionist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
