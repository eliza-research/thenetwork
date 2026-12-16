import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a stoker gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a stoker in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 stokers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two stokers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a stoker request starts a gig command, a question does not", () => {
  expect(isGigCommand("need a stoker in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 stokers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a stoker?")).toBe(false);
});

test("a refused stoker and lookalikes do not supply the category", () => {
  expect(parseGigPosting("post a gig: need a tutor, not a stoker").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a stoke in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a stokerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 stokersx in Brooklyn, $50/hr").category).toBeUndefined();
});
