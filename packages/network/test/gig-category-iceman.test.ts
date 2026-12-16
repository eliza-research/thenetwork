import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an iceman gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need an iceman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 icemen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two icemen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("an iceman request starts a gig command, a question does not", () => {
  expect(isGigCommand("need an iceman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 icemen in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need an iceman?")).toBe(false);
});

test("a refused iceman and lookalikes do not supply the category", () => {
  expect(parseGigPosting("post a gig: need a tutor, not an iceman").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need ice in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an icemanx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 icemenx in Brooklyn, $50/hr").category).toBeUndefined();
});
