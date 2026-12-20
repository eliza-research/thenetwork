import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a blocklayer gig reads as labor_moving like a bricklayer gig", () => {
  expect(parseGigPosting("post a gig: need a blocklayer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 blocklayers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two blocklayers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a bricklayer in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a blocklayer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three blocklayers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no blocklayers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a blocklayerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two blocklayers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a blocklayer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need an electrician in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("review spellings for blocklayer classify as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a block layer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 block layers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a block-layer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 block-layers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
});
