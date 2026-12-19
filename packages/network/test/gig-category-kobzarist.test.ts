import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a kobzarist gig reads as creative like a florist or magician gig", () => {
  expect(parseGigPosting("post a gig: need a kobzarist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 kobzarists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a singular or counted kobzarist request starts a gig", () => {
  expect(isGigCommand("need a kobzarist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 kobzarists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two kobzarists?")).toBe(false);
});

test("a refused kobzarist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: no kobzarists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two kobzarists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: need a kobzaristx in Brooklyn, $50/hr").category).toBeUndefined();
});
