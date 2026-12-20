import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a bryologist gig reads as labor_moving like an arborist or gardener gig", () => {
  expect(parseGigPosting("post a gig: need a bryologist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 bryologists in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an arborist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a counted bryologist request reads as slots with its category", () => {
  const request = "need two bryologists in Brooklyn, $50/hr";
  expect(isGigCommand(request)).toBe(true);
  expect(parseGigPosting(request)).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("not two bryologists, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three bryologists").slots).toBeUndefined();
});

test("bryology or a bryologist lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need bryology in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bryologistx in Brooklyn, $50/hr").category).toBeUndefined();
});
