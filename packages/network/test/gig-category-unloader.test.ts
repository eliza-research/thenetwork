import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an unloader gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need an unloader in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 unloaders in Brooklyn, $25/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two unloaders in Brooklyn, $25/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need unloading in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $25/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an unloader")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three unloaders").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no unloaders needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an unloaderx in Brooklyn, $25/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need unloadingx in Brooklyn, $25/hr").category).toBeUndefined();
  expect(isGigCommand("need two unloaders in Brooklyn, $25/hr")).toBe(true);
  expect(isGigCommand("Need an unloader?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $25/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $25/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $25/hr").category).toBe("tutoring");
});
