import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a fire performer gig reads as creative like a magician gig", () => {
  expect(parseGigPosting("post a gig: need a fire performer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need fire performers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a fire-performer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 fire performers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two fire performers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need fire performing in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need fire-performing in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a fire performer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three fire performers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no fire performers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no fire performing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not fire performing")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not fire-performing").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a fire performerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need fire performingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a fire in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a performer in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a firefighter in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a fire performer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a fire-performer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two fire performers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a fire performer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
