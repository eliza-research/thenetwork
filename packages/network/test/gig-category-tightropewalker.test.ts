import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a tightrope walker gig reads as creative like a magician gig", () => {
  expect(parseGigPosting("post a gig: need a tightropewalker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need tightropewalkers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tightrope walker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tightrope-walker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 tightrope walkers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two tightrope walkers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need tightropewalking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need tightrope walking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need tightrope-walking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a tightrope walker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three tightrope walkers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no tightrope walkers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no tightropewalking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no tightrope walking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not tightrope walking")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not tightrope-walking").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tightropewalkerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need tightrope walkingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tightrope in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a walker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a tightrope walker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a tightropewalker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two tightrope walkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a tightrope walker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
