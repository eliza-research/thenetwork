import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a fire breather gig reads as creative like a magician gig", () => {
  expect(parseGigPosting("post a gig: need a fire breather in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need fire breathers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a fire-breather in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a firebreather in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 fire breathers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two fire-breathers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need fire breathing in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need fire-breathing in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need firebreathing in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a fire breather")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three fire breathers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no fire breathers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no fire breathing needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not fire-breathing")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: fire breathers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: fire breathers aren't required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: fire breathers are no longer needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: a fire breather is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: fire breathing is not required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: fire-breathing isn't needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: firebreathing is no longer required").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a fire breatherx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need fire breathingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need fire in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a breather in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a fire breather in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need fire breathers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for fire-breathers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring a fire breather in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring fire breathers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring 2 fire breathers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring two fire breathers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two fire breathers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a fire breather?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("postposed refusal without copula does not supply category", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, fire breathers not needed").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: fire breathers not required").category).toBeUndefined();
});

test("bare no-longer refusal does not supply category", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, fire breathers no longer required").category).toBe("tutoring");
});
