import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a horticulturist gig reads as labor_moving like a gardener gig", () => {
  expect(parseGigPosting("post a gig: need a horticulturist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 horticulturists in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two horticulturists in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a horticulturist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three horticulturists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no horticulturists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a horticulturistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two horticulturists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a horticulturist?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a landscaper in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("alternate spelling: horticulturalist(s)", () => {
  expect(parseGigPosting("post a gig: need a horticulturalist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 horticulturalists in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two horticulturalists in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
});
