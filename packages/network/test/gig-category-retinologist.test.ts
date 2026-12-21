import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a retinologist gig reads as writing_ops, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a retinologist in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 retinologists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
  expect(isGigCommand("need two retinologists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two retinologists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
});

test("the requested count belongs to the worker role for retinologists", () => {
  expect(parseGigPosting("not two retinologists, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three retinologists").slots).toBeUndefined();
  expect(isGigCommand("Do you need two retinologists?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
