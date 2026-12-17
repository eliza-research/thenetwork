import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a machetero gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a machetero in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 macheteros in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two macheteros in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("machetero starts a gig, and a refused machetero does not supply category or count", () => {
  expect(isGigCommand("need a machetero in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 macheteros in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 tutors, not a machetero")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no macheteros needed").category).toBeUndefined();
});

test("a machetero lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a macheterox in Brooklyn, $50/hr").category).toBeUndefined();
});
