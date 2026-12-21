import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a roustabout gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a roustabout in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 roustabouts in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two roustabouts in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need roustabouting in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need roustabout work in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a roustabout")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three roustabouts").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no roustabouts needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, no roustabouting needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, no roustabout work needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper, no need for roustabouting").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper instead of roustabout work").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper rather than roustabouting").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a helper, not looking for roustabouting").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need roustabouting in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a roustaboutx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need roustaboutingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two roustabouts in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a roustabout?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need an exterminator in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
