import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a teacher gig reads as tutoring, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a teacher in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need 2 teachers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "tutoring" });
  expect(isGigCommand("need two teachers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two teachers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "tutoring" });
});

test("the requested count belongs to the worker role for teachers", () => {
  expect(parseGigPosting("not two teachers, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three teachers").slots).toBeUndefined();
  expect(isGigCommand("Do you need two teachers?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
