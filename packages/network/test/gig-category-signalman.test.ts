import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a signalman gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a signalman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 signalmen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two signalmen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a signalman request starts a gig command, a question does not", () => {
  expect(isGigCommand("need a signalman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 signalmen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a signalman?")).toBe(false);
});

test("a refused signalman and lookalikes do not supply the category", () => {
  expect(parseGigPosting("post a gig: need a tutor, not a signalman").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a signal in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a signalmanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 signalmenx in Brooklyn, $50/hr").category).toBeUndefined();
});
