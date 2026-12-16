import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a gravedigger gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a gravedigger in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a grave digger in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a stated gravedigger count reads as slots, digit or spelled", () => {
  expect(parseGigPosting("post a gig: need 2 gravediggers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two gravediggers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need 3 grave diggers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 3 });
});

test("asking for a gravedigger starts a gig, a question does not", () => {
  expect(isGigCommand("need a gravedigger in Brooklyn")).toBe(true);
  expect(isGigCommand("need a grave digger in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 gravediggers in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need a gravedigger?")).toBe(false);
});

test("a refused gravedigger count does not set the category or slots", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not 3 gravediggers")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two gravediggers, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
});

test("a bare grave, digger, or gravedigger lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a grave in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a digger in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a gravediggerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 gravediggerx in Brooklyn, $50/hr").slots).toBeUndefined();
});
