import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a coach gig reads as tutoring, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a coach in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 coaches in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "tutoring" });
  expect(isGigCommand("need two coaches in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two coaches in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "tutoring" });
});

test("the requested count belongs to the worker role for coaches", () => {
  expect(parseGigPosting("not two coaches, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three coaches").slots).toBeUndefined();
  expect(isGigCommand("Do you need two coaches?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need coaching in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
