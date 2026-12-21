import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a arthroscopist gig reads as writing_ops, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need an arthroscopist in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 arthroscopists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
  expect(isGigCommand("need two arthroscopists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two arthroscopists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
});

test("the requested count belongs to the worker role for arthroscopists", () => {
  expect(parseGigPosting("not two arthroscopists, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three arthroscopists").slots).toBeUndefined();
  expect(isGigCommand("Do you need two arthroscopists?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
