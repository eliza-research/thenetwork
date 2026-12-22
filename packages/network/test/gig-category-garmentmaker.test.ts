import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a garmentmaker gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a garmentmaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need garmentmakers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a garment maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a garment-maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 garment makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two garment makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need garmentmaking in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need garment making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need garment-making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a garment maker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three garment makers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no garment makers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no garmentmaking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no garment making needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not garment making")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not garment-making").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a garmentmakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need garment makingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a garment in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a maker in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a garment maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a garmentmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two garment makers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a garment maker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("hiring/postposed refusal regression", () => {
  expect(isGigCommand("hiring a garmentmaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("hiring garmentmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need garmentmakers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: garmentmakers are not needed").category).toBeUndefined();
});
