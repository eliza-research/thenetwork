import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a puppetmaker gig reads as creative like a tailor gig", () => {
  expect(parseGigPosting("post a gig: need a puppetmaker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 puppetmakers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two puppetmakers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need puppet making in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need puppetry in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tailor in Brooklyn, $50/hr").category).toBe("creative");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a puppetmaker")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three puppetmakers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no puppetmakers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a puppetmakerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a puppet in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two puppetmakers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a puppetmaker?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("spaced/hyphenated puppet maker forms are creative (reviewer)", () => {
  expect(parseGigPosting("post a gig: need a puppet maker in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 puppet-makers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need puppet making in Brooklyn, $50/hr").category).toBe("creative");
});
