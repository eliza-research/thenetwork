import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a flagman gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a flagman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 flagmen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two flagmen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a flagman request starts a gig command, a question does not", () => {
  expect(isGigCommand("need a flagman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 flagmen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a flagman?")).toBe(false);
});

test("a refused flagman and lookalikes do not supply the category", () => {
  expect(parseGigPosting("post a gig: need a tutor, not a flagman").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a flag in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a flagmanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 flagmenx in Brooklyn, $50/hr").category).toBeUndefined();
});
