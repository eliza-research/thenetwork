import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a didgeridooist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a didgeridooist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 didgeridooists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need didgeridooists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the didgeridooist count supplies the slots, digit or spelled", () => {
  expect(parseGigPosting("post a gig: need 1 didgeridooist, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
  expect(parseGigPosting("post a gig: need two didgeridooists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: three slots for didgeridooists")).toMatchObject({ category: "creative", slots: 3 });
});

test("a refused didgeridooist never supplies the category or count", () => {
  expect(parseGigPosting("post a gig: no didgeridooists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two didgeridooists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: need a tutor for didgeridooists").category).toBe("tutoring");
});

test("a didgeridooist request starts a gig, a question does not", () => {
  expect(isGigCommand("need a didgeridooist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 didgeridooists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a didgeridooist?")).toBe(false);
  expect(isGigCommand("We don't need a didgeridooist in Brooklyn, $50/hr")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a bookseller, $50/hr").category).toBeUndefined();
});
