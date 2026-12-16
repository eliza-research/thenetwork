import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a repairman gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a repairman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 repairmen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two repairmen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a repairman request starts a gig command, a question does not", () => {
  expect(isGigCommand("need a repairman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 repairmen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a repairman?")).toBe(false);
});

test("a refused repairman and lookalikes do not supply the category", () => {
  expect(parseGigPosting("post a gig: need a tutor, not a repairman").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a repair in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a repairmanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 repairmenx in Brooklyn, $50/hr").category).toBeUndefined();
});
