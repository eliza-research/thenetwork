import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a serviceman gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a serviceman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 servicemen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two servicemen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a serviceman request starts a gig command, a question does not", () => {
  expect(isGigCommand("need a serviceman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 servicemen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a serviceman?")).toBe(false);
});

test("a refused serviceman and lookalikes do not supply the category", () => {
  expect(parseGigPosting("post a gig: need a tutor, not a serviceman").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a service in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a servicemanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 servicemenx in Brooklyn, $50/hr").category).toBeUndefined();
});
