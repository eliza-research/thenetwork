import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a grouter gig reads as labor_moving like a tiler gig", () => {
  expect(parseGigPosting("post a gig: need a grouter in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 grouters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two grouters in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a tiler in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a grouter")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three grouters").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no grouters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a grouterx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two grouters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a grouter?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a glazier in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("spaced/hyphenated spelling also reads as labor_moving with counted slots", () => {
  expect(parseGigPosting("post a gig: need a grout installer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 grout installers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two grout installers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
});
