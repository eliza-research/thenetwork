import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a percussionist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a percussionist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 percussionists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("counted percussionists read as slots and start a gig, digit or spelled", () => {
  expect(parseGigPosting("post a gig: need 2 percussionists in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two percussionists in Brooklyn, $50/hr").slots).toBe(2);
  expect(isGigCommand("need a percussionist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 percussionists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two percussionists?")).toBe(false);
});

test("a refused percussionist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a percussionist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no percussionists needed").category).toBeUndefined();
});

test("a percussionist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a percussionistx in Brooklyn, $50/hr").category).toBeUndefined();
});
