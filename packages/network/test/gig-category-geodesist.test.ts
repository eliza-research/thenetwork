import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a geodesist gig reads as labor_moving like a handyman gig", () => {
  expect(parseGigPosting("post a gig: need a geodesist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 geodesists in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two geodesists in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a handyman in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a geodesist request starts a gig, a question or refusal does not", () => {
  expect(isGigCommand("need a geodesist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two geodesists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a geodesist?")).toBe(false);
  expect(isGigCommand("We don't need a geodesist in Brooklyn, $50/hr")).toBe(false);
});

test("a refused geodesist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need a tutor, not a geodesist")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("post a gig: not two geodesists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no geodesists needed").category).toBeUndefined();
});

test("a geodesist lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need a geodesistx in Brooklyn, $50/hr").category).toBeUndefined();
});
