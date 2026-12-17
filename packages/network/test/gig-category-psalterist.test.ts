import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a psalterist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a psalterist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 psalterists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two psalterists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a psalterist request starts a gig, a question or refusal does not", () => {
  expect(isGigCommand("need a psalterist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two psalterists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a psalterist?")).toBe(false);
  expect(isGigCommand("We don't need a psalterist in Brooklyn, $50/hr")).toBe(false);
});

test("a refused psalterist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a psalterist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two psalterists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no psalterists needed").category).toBeUndefined();
});

test("the bare instrument or a lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a psaltery in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a psalteristx in Brooklyn, $50/hr").category).toBeUndefined();
});
