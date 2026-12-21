import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a wrangler gig reads as labor_moving like a groundskeeper gig", () => {
  expect(parseGigPosting("post a gig: need a wrangler in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 wranglers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two wranglers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need wrangling in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a groundskeeper in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a wrangler")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three wranglers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no wranglers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a wranglerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need wrangle in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two wranglers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a wrangler?")).toBe(false);
});

test("wrangler apparel and data wrangling are not gigs", () => {
  expect(isGigCommand("need 2 Wrangler jackets for the film shoot")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 Wrangler jackets for the film shoot")).toMatchObject({ category: undefined, slots: undefined });
  expect(parseGigPosting("post a gig: need two Wrangler jeans in Brooklyn").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need help with data wrangling").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 wranglers to handle horses")).toMatchObject({ category: "labor_moving", slots: 2 });
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
