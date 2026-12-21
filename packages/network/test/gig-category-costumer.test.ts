import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a costumer gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a costumer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 costumers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two costumers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a costumer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three costumers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no costumers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a costumerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two costumers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a costumer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("costume designer/costuming is creative, plain designer stays dev_design (review)", () => {
  expect(parseGigPosting("post a gig: need a costume designer for a play, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need costuming for a play, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a designer in Brooklyn, $50/hr").category).toBe("dev_design");
});
