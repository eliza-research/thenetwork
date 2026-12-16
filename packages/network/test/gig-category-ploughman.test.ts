import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a ploughman gig reads as labor_moving like a handyman gig", () => {
  expect(parseGigPosting("post a gig: need a ploughman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 ploughmen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two ploughmen in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(isGigCommand("need a ploughman in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 ploughmen in Brooklyn, $50/hr")).toBe(true);
});

test("a refused ploughman does not supply the category and questions are not commands", () => {
  expect(parseGigPosting("post a gig: no ploughmen needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a ploughman")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(isGigCommand("Do you need two ploughmen?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a waiter in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});
