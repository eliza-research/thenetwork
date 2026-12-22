import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a shingler gig reads as labor_moving like a roofer gig", () => {
  expect(parseGigPosting("post a gig: need a shingler in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need shinglers in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a shingle installer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a shingle-installer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 shingle installers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two shinglers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need shingling in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need shingle installation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need shingle-installation in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a roofer in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a shingler")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three shinglers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no shinglers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no shingling needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no shingle installation needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not shingling")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not shingle-installation").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a shinglerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need shinglingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a shingle in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need shingles in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an installer in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a shingler in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a shingle installer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two shinglers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a shingler?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("hiring/postposed refusal regression", () => {
  expect(isGigCommand("hiring a shingler in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring shinglers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need shinglers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: shinglers are not needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: shingling is not needed").category).toBeUndefined();
});
