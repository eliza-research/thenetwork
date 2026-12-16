import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a milkman gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a milkman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 milkmen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two milkmen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a milkman request starts a gig command, a question does not", () => {
  expect(isGigCommand("need a milkman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 milkmen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a milkman?")).toBe(false);
});

test("a refused milkman and lookalikes do not supply the category", () => {
  expect(parseGigPosting("post a gig: need a tutor, not a milkman").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a milk in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a milkmanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 milkmenx in Brooklyn, $50/hr").category).toBeUndefined();
});
