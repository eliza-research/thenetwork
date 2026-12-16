import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a linesman gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a linesman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 linesmen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two linesmen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a linesman request starts a gig command, a question does not", () => {
  expect(isGigCommand("need a linesman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 linesmen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a linesman?")).toBe(false);
});

test("a refused linesman and lookalikes do not supply the category", () => {
  expect(parseGigPosting("post a gig: need a tutor, not a linesman").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a line in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a linesmanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 linesmenx in Brooklyn, $50/hr").category).toBeUndefined();
});
