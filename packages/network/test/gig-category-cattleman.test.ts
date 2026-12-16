import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a cattleman gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a cattleman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 cattlemen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two cattlemen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a cattleman request starts a gig, a question or refusal does not supply the category", () => {
  expect(isGigCommand("need a cattleman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 cattlemen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a cattleman?")).toBe(false);
  expect(parseGigPosting("post a gig: need a tutor, not a cattleman, $50/hr").category).toBe("tutoring");
});

test("bare cattle or a cattleman lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need cattle in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a cattlemanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 cattlemans in Brooklyn, $50/hr").category).toBeUndefined();
});
