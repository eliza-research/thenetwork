import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a framer gig reads as labor_moving like a carpenter gig", () => {
  expect(parseGigPosting("post a gig: need a framer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 framers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two framers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a carpenter in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a framer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three framers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no framers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a framerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two framers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a framer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need an assistant in Brooklyn, $50/hr").category).toBe("writing_ops");
});

test("qualified framing activity is labor_moving; bare framing is not (reviewer preempt)", () => {
  expect(parseGigPosting("post a gig: need house framing in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need framing in Brooklyn, $50/hr").category).toBeUndefined();
});
