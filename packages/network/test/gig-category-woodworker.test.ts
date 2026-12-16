import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a woodworker gig reads as labor_moving, singular or counted", () => {
  expect(parseGigPosting("post a gig: need a woodworker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 woodworkers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two woodworkers in Brooklyn, $50/hr").slots).toBe(2);
});

test("woodworker requests reach gig intake and offering, refused counts do not", () => {
  expect(isGigCommand("need a woodworker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 woodworkers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a woodworker?")).toBe(false);
  expect(parseNaturalGigIntent("I'm a woodworker offering custom shelves in Brooklyn, $50/hr")).toMatchObject({ side: "offering", category: "labor_moving" });
  expect(parseGigPosting("post a gig: need 2 photographers in Brooklyn, not 3 woodworkers, $50/hr")).toMatchObject({ category: "photography", slots: 2 });
});

test("a woodworker lookalike does not read as labor_moving or slots", () => {
  expect(parseGigPosting("post a gig: need a woodworkerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 woodworkerx in Brooklyn, $50/hr").slots).toBeUndefined();
});
