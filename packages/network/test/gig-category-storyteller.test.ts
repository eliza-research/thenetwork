import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a storyteller gig reads as creative like a magician gig", () => {
  expect(parseGigPosting("post a gig: need a storyteller in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need storytellers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a story teller in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a story-teller in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 story tellers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two storytellers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need storytelling in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need story telling in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need story-telling in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a story teller")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three storytellers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no story tellers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no storytelling needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no story telling needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not storytelling")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not story-telling").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a storytellerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need storytellingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a story in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a teller in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a story teller in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a storyteller in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two storytellers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a story teller?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
