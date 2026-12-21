import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a packer gig reads as labor_moving like a mover gig", () => {
  expect(parseGigPosting("post a gig: need a packer in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 packers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need two packers in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a packer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for three packers").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: no packers needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a packerx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(isGigCommand("need two packers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a packer?")).toBe(false);
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a chauffeur in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need an assistant in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("packing activity form is labor_moving (review)", () => {
  expect(parseGigPosting("post a gig: need packing for a house move, $50/hr").category).toBe("labor_moving");
});
