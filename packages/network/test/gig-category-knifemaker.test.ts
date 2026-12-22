import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a knifemaker gig reads as labor_moving like a welder gig", () => {
  expect(parseGigPosting("post a gig: need a knifemaker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a knife-maker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a knife maker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 knifemakers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two knife-makers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need knifemaking in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need knife-making in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need knife making in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a welder in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a knifemaker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three knifemakers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no knifemakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: no knifemaking needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not knife-making").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need knifemakingx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a knife in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need a knifemaker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a knife-maker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two knifemakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a knifemaker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
