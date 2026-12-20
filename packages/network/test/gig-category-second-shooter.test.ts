import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a second shooter gig reads as photography, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a second shooter in Brooklyn, $50/hr").category).toBe("photography");
  expect(parseGigPosting("post a gig: need 2 second shooters in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "photography" });
  expect(isGigCommand("need two second shooters in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two second shooters in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "photography" });
});

test("the requested count belongs to the worker role for second shooters", () => {
  expect(parseGigPosting("not two second shooters, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three second shooters").slots).toBeUndefined();
  expect(isGigCommand("Do you need two second shooters?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
