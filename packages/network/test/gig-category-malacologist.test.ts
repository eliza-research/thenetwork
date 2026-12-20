import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a malacologist gig reads as labor_moving like an arborist or gardener gig", () => {
  expect(parseGigPosting("post a gig: need a malacologist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 malacologists in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an arborist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a counted malacologist request reads as slots with its category", () => {
  const request = "need two malacologists in Brooklyn, $50/hr";
  expect(isGigCommand(request)).toBe(true);
  expect(parseGigPosting(request)).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("not two malacologists, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three malacologists").slots).toBeUndefined();
});

test("malacology or a malacologist lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need malacology in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a malacologistx in Brooklyn, $50/hr").category).toBeUndefined();
});
