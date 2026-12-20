import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an apiarist gig reads as labor_moving like an arborist or gardener gig", () => {
  expect(parseGigPosting("post a gig: need an apiarist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 apiarists in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need an arborist in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a gardener in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a counted apiarist request reads as slots with its category", () => {
  const request = "need two apiarists in Brooklyn, $50/hr";
  expect(isGigCommand(request)).toBe(true);
  expect(parseGigPosting(request)).toMatchObject({ slots: 2, category: "labor_moving" });
  expect(parseGigPosting("not two apiarists, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three apiarists").slots).toBeUndefined();
});

test("an apiary or an apiarist lookalike does not read as labor_moving", () => {
  expect(parseGigPosting("post a gig: need an apiary in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need an apiaristx in Brooklyn, $50/hr").category).toBeUndefined();
});
