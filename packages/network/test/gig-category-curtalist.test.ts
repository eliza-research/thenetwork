import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a curtalist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a curtalist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a curtal player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 curtalists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two curtal players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});

test("a refused curtalist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a curtalist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no curtalists needed").category).toBeUndefined();
});

test("curtalist requests start a gig, questions do not", () => {
  expect(isGigCommand("need a curtalist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a curtal player in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 curtalists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a curtalist?")).toBe(false);
});

test("a curtalist lookalike and the bare instrument do not read as creative", () => {
  expect(parseGigPosting("post a gig: need a curtalistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a curtal in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});
