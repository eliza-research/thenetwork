import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an entertainer gig reads as creative like a magician gig", () => {
  expect(parseGigPosting("post a gig: need an entertainer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need entertainers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 entertainers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two entertainers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need entertaining in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an entertainer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three entertainers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no entertainers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no entertaining needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not entertaining")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need an entertainerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need entertainingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need an entertainer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two entertainers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an entertainer?")).toBe(false);
});

test("bare-plural entertainer requests start a gig", () => {
  expect(isGigCommand("need entertainers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for entertainers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring entertainers in Brooklyn, $50/hr")).toBe(true);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
