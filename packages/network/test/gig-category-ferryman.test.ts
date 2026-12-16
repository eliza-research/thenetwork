import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a ferryman gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a ferryman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 ferrymen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two ferrymen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a ferryman request starts a gig command, a question does not", () => {
  expect(isGigCommand("need a ferryman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 ferrymen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a ferryman?")).toBe(false);
});

test("a refused ferryman and lookalikes do not supply the category", () => {
  expect(parseGigPosting("post a gig: need a tutor, not a ferryman").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a ferry in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a ferrymanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 ferrymenx in Brooklyn, $50/hr").category).toBeUndefined();
});
