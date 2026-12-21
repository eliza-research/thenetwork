import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a storyboard artist gig reads as creative like an illustrator gig", () => {
  expect(parseGigPosting("post a gig: need a storyboard artist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 storyboard artists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two storyboard artists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need storyboarding in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need an illustrator in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a storyboard artist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three storyboard artists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no storyboard artists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a storyboard artistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need storyboardingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a storyboard in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an artist in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two storyboard artists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a storyboard artist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("hyphenated storyboard-artist form is creative (reviewer)", () => {
  expect(parseGigPosting("post a gig: need a storyboard-artist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 storyboard-artists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});
