import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a cantor gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a cantor in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 cantors in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need cantors in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the cantor count supplies the slots, digit or spelled", () => {
  expect(parseGigPosting("post a gig: need 1 cantor, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
  expect(parseGigPosting("post a gig: need two cantors in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: three slots for cantors")).toMatchObject({ category: "creative", slots: 3 });
});

test("a refused cantor never supplies the category or count", () => {
  expect(parseGigPosting("post a gig: no cantors needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two cantors, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: need a tutor for cantors").category).toBe("tutoring");
});

test("a cantor request starts a gig, a question does not", () => {
  expect(isGigCommand("need a cantor in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 cantors in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a cantor?")).toBe(false);
  expect(isGigCommand("We don't need a cantor in Brooklyn, $50/hr")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a bookseller, $50/hr").category).toBeUndefined();
});
