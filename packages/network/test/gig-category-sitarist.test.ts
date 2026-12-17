import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a sitarist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a sitarist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 sitarists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a sitarist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a sitaristx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("counted and spelled sitarist requests carry their slot count", () => {
  expect(parseGigPosting("post a gig: need 2 sitarists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two sitarists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 1 sitarist, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
});

test("a refused sitarist request does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: not two sitarists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no sitarists needed").category).toBeUndefined();
});

test("a sitarist request starts a gig, a question does not", () => {
  expect(isGigCommand("need a sitarist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 sitarists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a sitarist?")).toBe(false);
  expect(isGigCommand("We don't need a sitarist in Brooklyn, $50/hr")).toBe(false);
});
