import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a bargeman gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a bargeman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 bargemen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two bargemen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a bargeman request starts a gig command, a question does not", () => {
  expect(isGigCommand("need a bargeman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 bargemen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a bargeman?")).toBe(false);
});

test("a refused bargeman and lookalikes do not supply the category", () => {
  expect(parseGigPosting("post a gig: need a tutor, not a bargeman").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a barge in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bargemanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 bargemenx in Brooklyn, $50/hr").category).toBeUndefined();
});
