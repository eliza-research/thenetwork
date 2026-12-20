import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a cosmetologist gig reads as creative, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a cosmetologist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 cosmetologists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(isGigCommand("need two cosmetologists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two cosmetologists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
});

test("the requested count belongs to the worker role for cosmetologists", () => {
  expect(parseGigPosting("not two cosmetologists, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three cosmetologists").slots).toBeUndefined();
  expect(isGigCommand("Do you need two cosmetologists?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
