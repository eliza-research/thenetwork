import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a brakeman gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a brakeman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 brakemen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two brakemen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a brakeman request starts a gig command, a question does not", () => {
  expect(isGigCommand("need a brakeman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 brakemen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a brakeman?")).toBe(false);
});

test("a refused brakeman and lookalikes do not supply the category", () => {
  expect(parseGigPosting("post a gig: need a tutor, not a brakeman").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a brake in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a brakemanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 brakemenx in Brooklyn, $50/hr").category).toBeUndefined();
});
