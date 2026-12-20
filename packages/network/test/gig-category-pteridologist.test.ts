import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a pteridologist gig reads as labor_moving like an arborist or gardener gig", () => {
  expect(parseGigPosting("post a gig: need a pteridologist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 pteridologists in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an arborist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a counted pteridologist request reads as slots with its category", () => {
  const request = "need two pteridologists in Brooklyn, $50/hr";
  expect(isGigCommand(request)).toBe(true);
  expect(parseGigPosting(request)).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("not two pteridologists, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three pteridologists").slots).toBeUndefined();
});

test("pteridology or a pteridologist lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need pteridology in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a pteridologistx in Brooklyn, $50/hr").category).toBeUndefined();
});
