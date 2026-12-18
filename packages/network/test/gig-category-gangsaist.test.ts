import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a gangsaist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a gangsaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 gangsaists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the requested gangsaist count determines the slots", () => {
  expect(parseGigPosting("post a gig: need 1 gangsaist, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
  expect(parseGigPosting("post a gig: need two gangsaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(isGigCommand("need 2 gangsaists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two gangsaists?")).toBe(false);
});

test("a refused gangsaist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a gangsaist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no gangsaists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two gangsaists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: need a tutor for gangsaists").category).toBe("tutoring");
});

test("the bare instrument or a lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a gangsa in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a gangsaistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});
