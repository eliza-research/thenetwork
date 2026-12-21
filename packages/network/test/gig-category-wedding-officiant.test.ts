import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a wedding officiant gig reads as writing_ops, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a wedding officiant in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 wedding officiants in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
  expect(isGigCommand("need two wedding officiants in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two wedding officiants in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
});

test("the requested count belongs to the worker role for wedding officiants", () => {
  expect(parseGigPosting("not two wedding officiants, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three wedding officiants").slots).toBeUndefined();
  expect(isGigCommand("Do you need two wedding officiants?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
