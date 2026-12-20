import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a massage therapist gig reads as creative, singular and counted plural alike", () => {
  expect(parseGigPosting("post a gig: need a massage therapist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 massage therapists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
  expect(isGigCommand("need two massage therapists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need two massage therapists in Brooklyn, $50/hr")).toMatchObject({ slots: 2, category: "creative" });
});

test("the requested count belongs to the worker role for massage therapists", () => {
  expect(parseGigPosting("not two massage therapists, need three tutors")).toMatchObject({ slots: 3, category: "tutoring" });
  expect(parseGigPosting("need a tutor to help three massage therapists").slots).toBeUndefined();
  expect(isGigCommand("Do you need two massage therapists?")).toBe(false);
});

test("existing gig category readings are unchanged", () => {
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a helper in Brooklyn, $50/hr, photography").category).toBe("photography");
});
