import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a qa tester gig reads as dev_design, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a qa tester in Brooklyn, $50/hr").category).toBe("dev_design");
  expect(parseGigPosting("post a gig: need 2 qa testers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "dev_design" });
  expect(isGigCommand("need two qa testers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two qa testers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "dev_design" });
});

test("the requested count belongs to the worker role for qa testers", () => {
  expect(parseGigPosting("not two qa testers, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three qa testers").slots).toBeUndefined();
  expect(isGigCommand("Do you need two qa testers?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
