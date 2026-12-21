import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a smelter gig reads as labor_moving like a welder gig", () => {
  expect(parseGigPosting("post a gig: need a smelter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 smelters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two smelters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a smelter")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three smelters").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no smelters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a smelterx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two smelters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a smelter?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mechanic in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("smelting activity form is labor_moving (review)", () => {
  expect(parseGigPosting("post a gig: need smelting for scrap copper, $50/hr").category).toBe("labor_moving");
});
