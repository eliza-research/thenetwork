import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a dairyman gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a dairyman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 dairymen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two dairymen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a dairyman request starts a gig command, a question does not", () => {
  expect(isGigCommand("need a dairyman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 dairymen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a dairyman?")).toBe(false);
});

test("a refused dairyman and lookalikes do not supply the category", () => {
  expect(parseGigPosting("post a gig: need a tutor, not a dairyman").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a dairy in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a dairymanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 dairymenx in Brooklyn, $50/hr").category).toBeUndefined();
});
