import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a fireman gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a fireman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 firemen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two firemen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a fireman request starts a gig command, a question does not", () => {
  expect(isGigCommand("need a fireman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 firemen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a fireman?")).toBe(false);
});

test("a refused fireman and lookalikes do not supply the category", () => {
  expect(parseGigPosting("post a gig: need a tutor, not a fireman").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a fire in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a firemanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 firemenx in Brooklyn, $50/hr").category).toBeUndefined();
});
