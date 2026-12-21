import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a herder gig reads as labor_moving like a gardener gig", () => {
  expect(parseGigPosting("post a gig: need a herder in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 herders in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two herders in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a herder")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three herders").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no herders needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a herderx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two herders in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a herder?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a landscaper in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("sheepherder/goatherder compounds are labor_moving with slots (review)", () => {
  expect(parseGigPosting("post a gig: need 2 sheepherders in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a goatherder in Brooklyn, $50/hr").category).toBe("labor_moving");
});
