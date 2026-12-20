import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an electroplater gig reads as labor_moving like a welder gig", () => {
  expect(parseGigPosting("post a gig: need an electroplater in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 electroplaters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two electroplaters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not an electroplater")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three electroplaters").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no electroplaters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an electroplaterx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two electroplaters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need an electroplater?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("spaced/hyphenated electro plater reads as labor_moving", () => {
  expect(parseGigPosting("post a gig: need an electro plater in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 electro-platers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
});
