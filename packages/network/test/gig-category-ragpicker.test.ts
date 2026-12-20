import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a ragpicker gig reads as labor_moving like a cleaner gig", () => {
  expect(parseGigPosting("post a gig: need a ragpicker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 ragpickers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two ragpickers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a cleaner in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a ragpicker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three ragpickers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no ragpickers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a ragpickerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two ragpickers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a ragpicker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a janitor in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr").category).toBe("photography");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("spaced and hyphenated rag picker spellings also read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a rag picker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 rag-pickers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
});
